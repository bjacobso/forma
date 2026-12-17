import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { source } from "../../examples/workspace/prelude.mjs";

// Pass a built worktree to compare the same fixture across revisions.
const cwd = resolve(process.argv[2] ?? ".");
const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const paths = git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "packages/*/src/*").split("\0").filter(Boolean);
const lines = { authored: 0, generated: 0 };
for (const path of paths) {
  const category = path.includes(".generated.") ? "generated" : "authored";
  lines[category] += readFileSync(resolve(cwd, path), "utf8").split("\n").length - 1;
}
const load = name => import(pathToFileURL(resolve(cwd, "packages/core/dist/" + name + ".mjs")));
const { openSession } = await load("Session");
const { emitMany } = await load("Artifact");
const session = openSession({ id: "batch-probe" });
session.rememberSource({ id: "prelude.lisp", text: source, kind: "prelude" });
for (let i = 0; i < 40; i++) {
  session.rememberSource({ id: i + ".lisp", text: `(doc d${i} "Doc")\n(sign s${i} d${(i + 1) % 40})` });
}
const samples = [];
let digest;
for (let i = 0; i < 4; i++) {
  const start = performance.now();
  const result = emitMany({ session });
  if (i > 0) samples.push(Math.round(performance.now() - start));
  assert.equal(result.ok, true, JSON.stringify(result.results.find(r => !r.ok)));
  assert.equal(result.declarationCount, 80);
  const hash = createHash("sha256").update(JSON.stringify(result)).digest("hex");
  assert.equal(digest ??= hash, hash);
}
console.log(JSON.stringify({ revision: git("rev-parse", "--short", "HEAD"), lines, samplesMs: samples, digest }));
