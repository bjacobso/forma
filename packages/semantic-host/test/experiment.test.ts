import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/cli/mcp.js";
import { createSemanticRepl, runExperiment, replayExperiment } from "../src/index.js";
import { contentDigest } from "../src/checkpoint.js";

const source = readFileSync(
  new URL("../../../examples/semantic-repl/experiment.forma", import.meta.url),
  "utf8",
);
const policy = "(: fee (-> Int Int)) (define fee [x] (if (> x 10000) 1 0)) (export fee)";
const laws = "(prove free :vars {:x Int} :when (<= x 10000) :holds (= (fee x) 0))";

test("offline evidence survives JSON, rejects alteration and rechecks even rehashed claims", async () => {
  const bundle = await runExperiment(source);
  expect(bundle.results).toMatchObject([
    { report: { changed: 0, total: 2 } },
    { smallestObservedWitness: { args: [{ kind: "int", value: 10000 }] } },
    { evidence: [{ verdict: "bounded" }] },
    { evidence: [{ verdict: "refuted", answer: { revalidated: true } }] },
  ]);
  expect(await replayExperiment(JSON.parse(JSON.stringify(bundle)))).toEqual(bundle);
  const { digest, ...data } = bundle;
  data.results.reverse();
  await expect(replayExperiment({ ...data, digest })).rejects.toThrow(/digest/);
  await expect(replayExperiment({ ...data, digest: contentDigest(data) })).rejects.toThrow(/differed/);
});

test("bounded experiment grammar rejects arbitrary operations, invalid handles and excessive domains", async () => {
  for (const bad of [
    source.replace("(try base", "(try missing"),
    source.replace("(pin ", "(read-file "),
    source.replace("9999 10001", "0 1000000"),
    source.replace("candidate (try", "base (try"),
    source + " (define injected 1)",
    source.replace("(prove free", "(define free"),
  ])
    await expect(runExperiment(bad)).rejects.toThrow();
});

test("MCP and REPL verify live revisions, isolate sessions and replay portable experiments", async () => {
  const { server } = await createMcpServer();
  const client = new Client({ name: "experiment", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args });
    return {
      isError: reply.isError === true,
      content: reply.content,
      structuredContent: reply.structuredContent as Record<string, unknown>,
    };
  };
  const repl = createSemanticRepl();
  try {
    const pinned = await call("semantic_pin", {
      entryModuleId: "policy.lisp",
      modules: [{ sourceId: "policy.lisp", source: policy }],
    });
    const args = { revision: pinned.structuredContent!.revision, laws, min: 9999, max: 10001 };
    const verified = await call("semantic_verify", args);
    expect(verified.isError).not.toBe(true);
    expect((await call("semantic_verify", { ...args, session: "foreign" })).isError).toBe(true);
    expect((await call("semantic_verify", { ...args, max: 100000 })).isError).toBe(true);
    await repl.call({ input: ":pin --as base policy.lisp " + policy });
    const check = await repl.call({ input: ":verify base 9999 10001 " + laws });
    expect(check.result.ok, check.text).toBe(true);
    expect(check.result.payload).toEqual(verified.structuredContent!.report);
    await repl.call({ input: ":reset" });
    expect((await repl.call({ input: ":verify base 9999 10001 " + laws })).result.ok).toBe(false);
    const first = await call("semantic_experiment", { source });
    expect(first.content).toEqual([expect.objectContaining({text: expect.stringMatching(/10000[\s\S]*bounded[\s\S]*refuted/)})]);
    const bundle = first.structuredContent!.bundle;
    expect(bundle).toEqual(await runExperiment(source));
    const replay = await repl.call({ input: ":experiment " + JSON.stringify(bundle) });
    expect(replay.result.payload).toEqual(bundle);
    expect((await call("semantic_experiment", { bundle })).structuredContent!.bundle).toEqual(bundle);
    expect((await call("semantic_experiment", { source, bundle })).isError).toBe(true);
    const batch = await call("run", { source: "(define f [x] (+ x 1)) [(f 1) (f 2)]" });
    expect(batch.content).toEqual([{ type: "text", text: "[2 3]" }]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("checkpoints restore aliases into fresh sessions, reject drift and roll back partial imports", async () => {
  const original = createSemanticRepl();
  const restored = createSemanticRepl();
  await original.call({ input: ":pin --as base policy.lisp " + policy });
  await original.call({ input: ":try --as cand base policy.lisp " + policy.replace("> x", ">= x") });
  const saved = await original.call({ input: ":checkpoint" });
  expect(saved.result.ok, saved.text).toBe(true);
  const { digest, ...data } = JSON.parse(saved.text);
  expect(data.entries).toHaveLength(2);
  expect(data.entries[0]).not.toHaveProperty("id");
  const restore = (input: string) => restored.call({ input: ":restore " + input });
  data.entries[1].source = policy;
  expect((await restore(JSON.stringify({ ...data, digest }))).result.ok).toBe(false);
  expect((await restore(JSON.stringify({ ...data, digest: contentDigest(data) }))).result.ok).toBe(false);
  expect((await restored.call({ input: ":inspect base" })).result.ok).toBe(false);
  expect((await restore(saved.text)).result.ok).toBe(true);
  expect((await restore(saved.text)).result.ok).toBe(false);
  expect((await restored.call({ input: ":checkpoint" })).text).toEqual(saved.text);
  const verified = await restored.call({ input: ":verify cand 9999 10001 " + laws });
  expect(verified.result.payload).toMatchObject({ evidence: [{ verdict: "refuted" }] });
});

test("only direct verification uses configured backends and preserves unknown verdicts", async () => {
  const { SemanticJsonAbi } = await import("../src/json-abi.js");
  let calls = 0;
  const repl = createSemanticRepl(
    new SemanticJsonAbi(undefined, {
      verificationBackends: [
        {
          name: "configured",
          translator: "test",
          assumptions: [],
          async verify() {
            calls++;
            return { status: "unknown", reason: "test" };
          },
        },
      ],
    }),
  );
  await repl.call({ input: ":pin --as a policy.lisp " + policy });
  const checked = await repl.call({ input: ":verify a 9999 10001 " + laws });
  expect(checked.result.payload).toMatchObject({
    evidence: [{ verdict: "bounded" }, { backend: "configured", verdict: "unknown" }],
  });
  expect((await repl.call({ input: ":experiment " + source })).result.ok).toBe(true);
  expect(calls).toBe(1);
  expect((await repl.call({ input: ":verify a 0 10 " + (laws + " ").repeat(5) })).result.ok).toBe(false);
  expect(calls).toBe(1);
});
