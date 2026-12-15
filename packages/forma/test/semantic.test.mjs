import assert from "node:assert/strict";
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
