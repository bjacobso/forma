import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { buildBinary } from "./build-binary.mjs";

describe("standalone native CLI binary (node-sea)", () => {
  let binDir;
  let emptyCwd;
  let binaryPath;

  before(async () => {
    binDir = mkdtempSync(join(tmpdir(), "forma-bin-out-"));
    emptyCwd = mkdtempSync(join(tmpdir(), "forma-bin-empty-cwd-"));
    binaryPath = join(binDir, process.platform === "win32" ? "forma.exe" : "forma");
    const built = await buildBinary({ target: "node-sea", out: binaryPath });
    assert.equal(built.target, "node-sea");
    assert.ok(built.sizeBytes > 1024 * 1024, `expected binary > 1MB, got ${built.sizeBytes}`);
  });

  after(() => {
    if (binDir) rmSync(binDir, { recursive: true, force: true });
    if (emptyCwd) rmSync(emptyCwd, { recursive: true, force: true });
  });

  function runForma(args) {
    return spawnSync(binaryPath, args, {
      cwd: emptyCwd,
      encoding: "utf8",
      env: { ...process.env, NODE_PATH: "" },
    });
  }

  it("prints version JSON with zero node_modules", () => {
    const res = runForma(["version"]);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    const manifest = JSON.parse(readFileSync(new URL("../packages/forma/package.json", import.meta.url), "utf8"));
    assert.equal(parsed.value.engineVersion, manifest.version);
    assert.equal(parsed.value.engine, "forma-typescript");
  });

  it("prints usage help", () => {
    const res = runForma(["help"]);
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /^  (mcp|lsp)\s/m);
    assert.match(res.stdout, /Usage: forma <command>/);
  });

  it("typechecks valid and invalid Forma files", () => {
    const okFile = join(emptyCwd, "ok.lisp");
    const badFile = join(emptyCwd, "bad.lisp");
    writeFileSync(okFile, "(: inc (-> Int Int))\n(define inc [x] (+ x 1))\n(inc 41)\n");
    writeFileSync(badFile, '(+ 1 "nope")\n');

    const okRes = runForma(["check", okFile]);
    assert.equal(okRes.status, 0, okRes.stderr);

    const badRes = runForma(["check", badFile]);
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /error\[/);
  });

  it("evaluates a Forma file via run", () => {
    const prog = join(emptyCwd, "run.lisp");
    writeFileSync(prog, "(+ 20 22)\n");
    const res = runForma(["run", prog]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "42");
  });

  it("runs Forma tests via test", () => {
    const suite = join(emptyCwd, "math-test.lisp");
    writeFileSync(
      suite,
      '(import "forma:test" [test is is=])\n(test "addition" (is= (+ 1 2) 3))\n(test "truth" (is true))\n',
    );
    const res = runForma(["test", suite, "--json"]);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.results.length, 2);
  });

  it("formats Forma files via fmt --check and in-place", () => {
    const messy = join(emptyCwd, "messy.lisp");
    writeFileSync(messy, "(  +   1    2  )\n");

    const checkBefore = runForma(["fmt", "--check", messy]);
    assert.equal(checkBefore.status, 1);

    const formatRes = runForma(["fmt", messy]);
    assert.equal(formatRes.status, 0, formatRes.stderr);
    assert.equal(readFileSync(messy, "utf8").trim(), "(+ 1 2)");

    const checkAfter = runForma(["fmt", "--check", messy]);
    assert.equal(checkAfter.status, 0, checkAfter.stderr);
  });

  it("explains built-in diagnostics offline via explain", () => {
    const res = runForma(["explain", "elaborate/unknown-form", "--json"]);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.value.code, "elaborate/unknown-form");
  });

  it("describes definitions in a Forma file via describe", () => {
    const mod = join(emptyCwd, "desc.lisp");
    writeFileSync(mod, "(define double [n] (+ n n))\n");
    const res = runForma(["describe", mod, "--format", "json"]);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.ok(Array.isArray(parsed.forms));
    assert.ok(Array.isArray(parsed.functions));
    assert.ok(Array.isArray(parsed.types));
    assert.deepEqual(parsed.diagnostics, []);
  });

  it("directs semantic REPL users to the npm distribution", () => {
    const res = runForma(["repl", "--semantic"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /npm install @forma-language\/forma/);
  });

  it("reports a clear message for optional-peer commands (mcp, lsp)", () => {
    const mcpRes = runForma(["mcp"]);
    assert.equal(mcpRes.status, 1);
    assert.match(mcpRes.stderr, /@modelcontextprotocol\/sdk/);

    const lspRes = runForma(["lsp"]);
    assert.equal(lspRes.status, 1);
    assert.match(lspRes.stderr, /vscode-languageserver/);
  });
});
