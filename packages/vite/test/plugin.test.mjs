import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { SourceMap } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { build, createServer } from "vite";
import forma, { forma as named } from "@forma-language/vite";

const program = value => [
  "# Review 🧾", "", "```forma", "(: needs-review (-> Int Bool))",
  "(define needs-review [x] (>= x " + value + "))", "```", "",
].join("\r\n");
const prelude = kind => `
(type ${kind} {:kind String :key String})
(form (document key)
  :types {:key (Declares ${kind})}
  :ir ${kind}
  {:kind "document" :key (str key)})`;
const catalog = key => "```forma\n(document " + key + ")\n```\n";

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), "forma vite-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (file, text) => writeFile(join(root, file), text);
  await write("review.forma.md", program("10"));
  await write("limit.lisp", "(: limit Int) (define limit 10)");
  await write("documents.lisp", prelude("Document"));
  await write("one.catalog.forma.md", catalog("guide"));
  await write("two.catalog.forma.md", catalog("receipt"));
  await write("app.ts", `
    import { needsReview } from "./review.forma.md";
    import { limit } from "./limit.lisp";
    import { keys } from "./one.catalog.forma.md";
    import raw from "./review.forma.md?raw";
    export const summary = [needsReview(limit - 1), needsReview(limit), keys, raw];
  `);
  const config = {
    root, configFile: false, logLevel: "silent",
    plugins: [forma({
      contracts: [{ file: "review.forma.md", name: "needs-review", from: "./host.js", type: "Rule" }],
      resources: { suffix: ".catalog.forma.md", preludes: ["documents.lisp"], payloads: true },
    })],
  };
  return { root, config, write };
}

test("production builds execute the runtime projection and keep asset queries intact", async t => {
  assert.equal(named, forma);
  const { root, config } = await project(t);
  await build({ ...config, build: { lib: { entry: "app.ts", formats: ["es"], fileName: () => "app.mjs" } } });
  const file = join(root, "dist/app.mjs");
  assert.doesNotMatch(await readFile(file, "utf8"), /@forma-language|node:|host\.js|_value/);
  const { summary } = await import(pathToFileURL(file).href);
  assert.deepEqual(summary, [false, true, { Document: ["guide"] }, program("10")]);
});

test("runtime errors in a bundled rule lead back to its Markdown definition", async t => {
  const { config, root, write } = await project(t);
  await write("review.forma.md", program("10") + [
    "Private prose 🧾", "~~~forma", "(: add-one (-> Int Int))", "(define add-one [x] (+ x 1))", "~~~", "",
  ].join("\r\n"));
  await write("app.ts", 'import { addOne } from "./review.forma.md"; addOne(Number.MAX_SAFE_INTEGER);');
  const options = {
    sourcemap: true, minify: false, lib: { entry: "app.ts", formats: ["es"], fileName: () => "app.mjs" },
    rolldownOptions: { output: { sourcemapExcludeSources: true } },
  };
  const file = join(root, "dist/app.mjs");
  await build({ ...config, build: options });
  const execute = () => spawnSync(process.execPath, ["--enable-source-maps", file], { encoding: "utf8" });
  const baseline = execute();
  assert.match(baseline.stderr, /RangeError: Int outside the safe integer range/);
  assert.doesNotMatch(baseline.stderr, /review\.forma\.md:10:9/);
  await build({ ...config, plugins: [forma({ runtimeSourceMaps: true })], build: options });
  const run = execute();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /RangeError: Int outside the safe integer range/);
  assert.match(run.stderr, /review\.forma\.md:10:9/);
  assert.doesNotMatch(run.stderr, /at __formaInt .*review\.forma\.md/);
  assert.doesNotMatch(await readFile(file + ".map", "utf8"), /host\.js|_value|Private prose/);
});

test("bundled resources match the workspace payloads before serialization", async t => {
  const { createLanguage } = await import("@forma-language/forma");
  const { createWorkspace } = await import("@forma-language/forma/analysis");
  const { root, config, write } = await project(t);
  const source = `(type Entry {:kind String :key String :values Json :missing (Optional String)})
    (form (entry key)
      :types {:key (Declares Entry)} :ir Entry
      {:kind "entry" :key (str key) :values [false 0 "" [] {} nil]})`;
  await write("documents.lisp", source);
  const path = "one.catalog.forma.md";
  const text = ["```forma", "(entry first-key)", "(entry second-key)", "```"].join("\n");
  await write(path, text);
  const language = await createLanguage({ preludes: [{ id: "documents.lisp", source }] });
  t.after(() => language.close());
  const snapshot = await (await createWorkspace(language, { sources: [{ path, source: text }] })).check();
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot.diagnostics));
  await build({ ...config, build: { lib: { entry: path, formats: ["es"], fileName: () => "resources.mjs" } } });
  const { resources } = await import(pathToFileURL(join(root, "dist/resources.mjs")).href);
  assert.deepEqual(resources, snapshot.declarations.map(d => d.payload));
  assert.deepEqual(resources[0].values, [false, 0, "", [], {}, null]);
  assert.equal(Object.hasOwn(resources[0], "missing"), false);
});

test("Forma diagnostics point into the original Markdown, including CRLF and Unicode", async t => {
  const { config, write } = await project(t);
  await write("review.forma.md", program('"oops"'));
  const server = await createServer({ ...config, server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true } });
  try {
    await assert.rejects(server.transformRequest("/review.forma.md"), error => {
      assert.match(error.message, /typecheck\/type-mismatch/);
      assert.match(error.loc.file, /review\.forma\.md$/);
      assert.equal(error.loc.line, 5);
      assert.equal(error.loc.column, program('"oops"').split("\n")[4].indexOf('"oops"'));
      return true;
    });
  } finally { await server.close(); }
});

test("development refreshes programs and both catalogs after a shared prelude edit", async t => {
  const { config, write } = await project(t);
  const settings = path => JSON.stringify({ resources: { suffix: ".catalog.forma.md", preludes: [path] } });
  await write("mapper.json", settings("documents.lisp"));
  // Test switching existing preludes independently of watcher coalescing
  // of a newly created file and its first edit.
  await write("alternate.lisp", prelude("Book"));
  config.plugins = [forma({ configFile: "mapper.json" })];
  const server = await createServer({ ...config, server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true } });
  const request = async name => (await server.transformRequest("/" + name)).code;
  async function definitionLine() {
    const { code, map } = await server.transformRequest("/review.forma.md");
    const line = code.split("\n").findIndex(text => text.includes(">="));
    return new SourceMap(map).findEntry(line, 0).originalLine;
  }
  async function changed(file, pattern) {
    // Observe actual Vite watcher invalidation. No synthetic hook invocations.
    const deadline = Date.now() + 10_000;
    let code;
    do {
      await sleep(50);
      code = await request(file);
      if (pattern.test(code)) return;
    } while (Date.now() < deadline);
    assert.match(code, pattern);
  }
  try {
    assert.match(await request("review.forma.md"), />= 10/);
    assert.equal(await definitionLine(), 4);
    assert.match(await request("one.catalog.forma.md"), /Document/);
    assert.match(await request("two.catalog.forma.md"), /Document/);
    await write("review.forma.md", "Extra prose\n" + program("21"));
    await changed("review.forma.md", />= 21/);
    assert.equal(await definitionLine(), 5);
    await write("documents.lisp", prelude("Manual"));
    await changed("one.catalog.forma.md", /Manual/);
    await changed("two.catalog.forma.md", /Manual/);
    await write("mapper.json", settings("alternate.lisp"));
    await changed("one.catalog.forma.md", /Book/);
    await write("alternate.lisp", prelude("Article"));
    await changed("two.catalog.forma.md", /Article/);
    await write("one.catalog.forma.md", catalog("renamed"));
    await changed("one.catalog.forma.md", /renamed/);
    assert.match(await request("two.catalog.forma.md"), /receipt/);
  } finally { await server.close(); }
});

test("a workspace edit refreshes its sibling and leaves independent modules cached", async t => {
  const { config, write } = await project(t);
  const group = ["one.catalog.forma.md", "two.catalog.forma.md"];
  const independent = "solo.catalog.forma.md";
  const program = "review.forma.md";
  await write(independent, catalog("standalone"));
  await write("mapper.json", JSON.stringify({
    resources: { suffix: ".catalog.forma.md", sources: group, preludes: ["documents.lisp"] },
  }));
  const transformed = new Set();
  config.plugins = [{
    name: "observe-transforms", enforce: "pre",
    transform(_text, id) { transformed.add(id.split("/").at(-1)); },
  }, forma({ configFile: "mapper.json" })];
  const server = await createServer({ ...config, server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true } });
  const request = async file => (await server.transformRequest("/" + file)).code;
  const files = [...group, independent, program];
  async function refresh(file, text, expected) {
    transformed.clear();
    await write(file, text);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      await sleep(50);
      for (const name of files) await request(name);
      if (transformed.has(group[1])) break;
    }
    assert.deepEqual([...transformed].sort(), expected.slice().sort());
  }
  try {
    for (const file of files) await request(file);
    await refresh(group[0], catalog("changed"), group);
    assert.match(await request(group[0]), /changed/);
    await refresh("documents.lisp", prelude("Manual"), [...group, independent]);
    assert.match(await request(independent), /Manual/);
    await refresh("mapper.json", JSON.stringify({
      resources: { suffix: ".catalog.forma.md", sources: group, preludes: ["documents.lisp"], payloads: true },
    }), files);
    assert.match(await request(independent), /resources/);
  } finally { await server.close(); }
});

test("a sibling edit invalidates the previously valid importing catalog", async t => {
  const { config, write } = await project(t);
  const one = "one.catalog.forma.md";
  const two = "two.catalog.forma.md";
  await write("documents.lisp", prelude("Document") + `
    (type Review {:kind String :key String :file String})
    (form (review key file)
      :types {:key (Declares Review) :file (Refers Document)}
      :ir Review {:kind "review" :key (str key) :file (str file)})`);
  await write(two, ["~~~forma", "(review approval guide)", "~~~"].join("\n"));
  config.plugins = [forma({ resources: {
    suffix: ".catalog.forma.md", sources: [one, two], preludes: ["documents.lisp"], payloads: true,
  } })];
  const server = await createServer({ ...config, server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true }, logLevel: "silent" });
  const request = async () => (await server.transformRequest("/" + two)).code;
  try {
    const before = await request();
    assert.match(before, /approval/);
    assert.doesNotMatch(before, /Document/);
    await write(one, catalog("manual"));
    const deadline = Date.now() + 10_000;
    await assert.rejects(async () => {
      while (Date.now() < deadline) {
        await sleep(50);
        await request();
      }
    }, /elaborate\/hole-type/);
    await write(one, catalog("guide"));
    let restored;
    while (Date.now() < deadline) {
      await sleep(50);
      try { restored = await request(); break; }
      catch (error) { assert.match(error.message, /elaborate\/hole-type/); }
    }
    assert.equal(restored, before);
  } finally { await server.close(); }
});
