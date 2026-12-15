import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDefaultLanguageHost } from "@forma-language/forma";
import { JsonAbi } from "@forma-language/forma/host/json-abi";
import { SemanticHost, SemanticJsonAbi } from "@forma-language/forma/semantic";

test("semantic methods and the request limit require explicit opt-in", async () => {
  const host = createDefaultLanguageHost();
  assert.equal("semanticPin" in host, false);
  assert.equal(typeof new SemanticHost().semanticPin, "function");
  const request = JSON.stringify({ op: "parse", source: ";" + "x".repeat(2 ** 21) + "\n42" });
  assert.equal((await new JsonAbi().handleJson(request)).ok, true);
  const capped = await new SemanticJsonAbi().handleJson(request);
  assert.equal(capped.diagnostics[0]?.code, "abi/limit-exceeded");
});

test("resetting the default session preserves its transaction snapshot", async () => {
  const host = createDefaultLanguageHost();
  const { sessionId } = await host.openSession({});
  try {
    await host.loadSourceBundle({ sessionId, sources: [
      { sourceId: "n.lisp", source: "(define n 42)", kind: "module" },
    ] });
    const snapshot = () => host.getSnapshot({ sessionId, branch: "main" });
    const before = await snapshot();
    await host.resetSession({ sessionId });
    assert.deepEqual(await snapshot(), before);
  } finally {
    await host.closeSession({ sessionId });
  }
});

const cli = join(import.meta.dirname, "../dist/cli.mjs");

test("semantic REPL loads startup preludes in either flag order and restores them on reset", t => {
  const dir = mkdtempSync(join(tmpdir(), "forma-semantic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "dose rules.lisp");
  writeFileSync(path, "(define (dose x) (+ x 7))");
  for (const args of [["--semantic", "--prelude", path], ["--prelude", path, "--semantic"]]) {
    const result = spawnSync(process.execPath, [cli, "repl", ...args], {
      input: "(dose 35)\n:reset\n(dose 35)\n:pin --json m.lisp (define n (dose 1))\n:quit\n",
      encoding: "utf8", timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/^42 : Int$/gm)?.length, 2, result.stdout);
    const pin = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
    assert.equal(pin.ok, true);
    assert.equal(pin.preludeIds.length, 1);
  }
});

test("semantic CLI rejects missing prelude paths and unsupported flags", () => {
  for (const args of [["repl", "--semantic", "--prelude"], ["mcp", "--bogus", "--semantic"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--prelude|Usage: forma mcp --semantic/);
  }
});
