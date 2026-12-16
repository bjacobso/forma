import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createMcpServer } from "../src/cli/mcp.js";
import { SemanticJsonAbi as JsonAbi } from "../src/json-abi.js";
import {
  EXPENSE_CATEGORIES,
  buildExpenseCandidateASource,
  buildExpenseCandidateBSource,
  createExpenseCases,
  createExpenseCasesWithout,
  loadExpenseBasePolicySource,
  loadExpenseWrapperSource,
} from "./semantic-fixtures/expense-oracle.js";

const cli = resolve(import.meta.dirname, "../dist/cli.mjs");

async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.content).toEqual([expect.objectContaining({ type: "text", text: expect.any(String) })]);
  return {
    isError: result.isError === true,
    text: (result.content as { text: string }[])[0]!.text,
    data: result.structuredContent as Record<string, any>,
  };
}

describe("MCP semantic tools (Card 3A, RFC 0031)", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "forma-mcp-semantic-")));
  const dir2 = realpathSync(mkdtempSync(join(tmpdir(), "forma-mcp-semantic-other-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "forma-mcp-semantic-outside-")));

  const client = new Client({ name: "forma-semantic-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "mcp", "--semantic"],
    cwd: dir,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk;
  });

  const basePolicy = loadExpenseBasePolicySource();
  const candidateAPolicy = buildExpenseCandidateASource(basePolicy);
  const candidateBPolicy = buildExpenseCandidateBSource(basePolicy);
  const observeSource = loadExpenseWrapperSource();
  const expenseCases = createExpenseCases().map((c) => ({ id: c.id, args: c.args }));

  beforeAll(async () => {
    mkdirSync(join(dir, "expense"), { recursive: true });
    writeFileSync(join(dir, "expense/policy.lisp"), basePolicy, "utf8");
    writeFileSync(join(dir, "expense/observe.lisp"), observeSource, "utf8");

    mkdirSync(join(dir2, "expense"), { recursive: true });
    writeFileSync(join(dir2, "expense/policy.lisp"), basePolicy, "utf8");
    writeFileSync(join(dir2, "expense/observe.lisp"), observeSource, "utf8");

    writeFileSync(join(outside, "secret.lisp"), "(export secret)\n(define secret 42)\n", "utf8");
    writeFileSync(join(outside, "evil-prelude.lisp"), "(define evil 1)\n", "utf8");
    symlinkSync(join(outside, "secret.lisp"), join(dir, "escape.lisp"));
    symlinkSync(join(outside, "evil-prelude.lisp"), join(dir, "escape-prelude.lisp"));
    writeFileSync(
      join(dir, "bad-import-symlink.lisp"),
      '(import "./escape.lisp" [secret])\n(export out)\n(define out secret)\n',
      "utf8",
    );
    writeFileSync(
      join(dir, "bad-import-relative.lisp"),
      `(import "${relative(dir, join(outside, "secret.lisp"))}" [secret])\n(export out)\n(define out secret)\n`,
      "utf8",
    );

    // Manifest pointing outside root
    const badPkgDir = join(dir, "bad-pkg");
    mkdirSync(badPkgDir, { recursive: true });
    writeFileSync(
      join(badPkgDir, "forma.json"),
      JSON.stringify({ name: "app", exports: {}, dependencies: { "evil-lib": relative(badPkgDir, outside) } }),
      "utf8",
    );
    writeFileSync(join(badPkgDir, "main.lisp"), "(export x)\n(define x 1)\n", "utf8");

    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test("advertises all 9 semantic tools alongside unchanged legacy tools including structural diff_snapshots", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "semantic_pin",
        "semantic_verify",
        "semantic_experiment",
        "semantic_inspect",
        "semantic_try",
        "semantic_compare",
        "semantic_discard",
        "semantic_distinguish",
        "semantic_propose",
        "diff_snapshots",
        "check",
        "run",
        "repl",
        "list_branches",
        "get_snapshot",
        "submit_transaction",
      ]),
    );

    const diffSnapshotsTool = tools.find((t) => t.name === "diff_snapshots")!;
    expect(diffSnapshotsTool.inputSchema.required).toEqual(["from", "to"]);
    const semanticCompareTool = tools.find((t) => t.name === "semantic_compare")!;
    expect(semanticCompareTool.inputSchema.required).toEqual(["left", "right", "observation", "cases"]);
    const semanticDistinguishTool = tools.find((t) => t.name === "semantic_distinguish")!;
    expect(semanticDistinguishTool.inputSchema.required).toEqual(["left", "right", "observation", "argDomains"]);
    const semanticProposeTool = tools.find((t) => t.name === "semantic_propose")!;
    expect(semanticProposeTool.inputSchema.required).toEqual(["base", "candidate"]);
    expect(stderr).toBe("");
  });

  test("runs full expense-rules workflow: pin (file + transitive imports) -> inspect -> try (A & B) -> compare (3/2/1/0) -> discard", async () => {
    // 1. Pin from confined file path (transitively loads ./policy.lisp)
    const pinned = await callTool(client, "semantic_pin", {
      path: "expense/observe.lisp",
      label: "expense-base",
    });
    expect(pinned.isError).toBe(false);
    expect(pinned.data).toMatchObject({
      ok: true,
      entryModuleId: "expense/observe.lisp",
      diagnostics: [],
    });
    expect(pinned.data.moduleIds).toEqual(["expense/observe.lisp", "expense/policy.lisp"]);
    // Host absolute temp path must never leak into moduleIds or graphDigest
    expect(JSON.stringify(pinned.data)).not.toContain(dir);

    const baseRev = pinned.data.revision;
    expect(baseRev).toMatchObject({
      id: expect.any(String),
      graphDigest: expect.stringMatching(/^graph:v1:/u),
      profileDigest: expect.stringMatching(/^profile:v1:/u),
    });

    // 2. Inspect required-approvals on the pinned revision
    const inspected = await callTool(client, "semantic_inspect", {
      revision: baseRev,
      target: "required-approvals",
    });
    expect(inspected.isError).toBe(false);
    expect(inspected.data.ok).toBe(true);
    expect(inspected.data.definitions.length).toBeGreaterThanOrEqual(1);
    const reqApprovals = inspected.data.definitions.find((d: { name: string }) => d.name === "required-approvals");
    expect(reqApprovals).toBeDefined();
    expect(reqApprovals.moduleId).toBe("expense/policy.lisp");
    expect(reqApprovals.directDependents.some((dep: string) => dep.includes("approvable?"))).toBe(true);
    expect(reqApprovals.span?.sourceId).toBe("expense/policy.lisp");

    // 3. Try Candidate A (> 10000) and Candidate B (>= 10000) in memory
    const tryA = await callTool(client, "semantic_try", {
      base: baseRev,
      label: "candidate-a",
      edits: [{ kind: "replace-source", moduleId: "expense/policy.lisp", source: candidateAPolicy }],
    });
    expect(tryA.isError).toBe(false);
    expect(tryA.data).toMatchObject({
      ok: true,
      base: baseRev,
      modifiedModuleIds: ["expense/policy.lisp"],
      diagnostics: [],
    });
    const revA = tryA.data.revision;

    const tryB = await callTool(client, "semantic_try", {
      base: baseRev,
      label: "candidate-b",
      edits: [{ kind: "replace-source", moduleId: "expense/policy.lisp", source: candidateBPolicy }],
    });
    expect(tryB.isError).toBe(false);
    expect(tryB.data.ok).toBe(true);
    const revB = tryB.data.revision;

    // Disk file remains untouched
    expect(readFileSync(join(dir, "expense/policy.lisp"), "utf8")).toBe(basePolicy);

    const observation = { moduleId: "expense/observe.lisp", exportName: "observe-alice-sample" };

    // 4. Compare all 4 pairs: exact 3 / 2 / 1 / 0
    const baseToA = await callTool(client, "semantic_compare", {
      left: baseRev,
      right: revA,
      observation,
      cases: expenseCases,
    });
    expect(baseToA.isError).toBe(false);
    expect(baseToA.data.report).toMatchObject({
      version: 1,
      status: "complete",
      total: 32,
      equal: 29,
      changed: 3,
      unavailable: 0,
      truncated: false,
    });
    expect(baseToA.data.report.witnesses.map((w: { caseId: string }) => w.caseId)).toEqual([
      "meals:7501",
      "meals:9999",
      "meals:10000",
    ]);

    const baseToB = await callTool(client, "semantic_compare", {
      left: baseRev,
      right: revB,
      observation,
      cases: expenseCases,
    });
    expect(baseToB.isError).toBe(false);
    expect(baseToB.data.report).toMatchObject({
      status: "complete",
      total: 32,
      equal: 30,
      changed: 2,
      unavailable: 0,
    });
    expect(baseToB.data.report.witnesses.map((w: { caseId: string }) => w.caseId)).toEqual([
      "meals:7501",
      "meals:9999",
    ]);

    const aToB = await callTool(client, "semantic_compare", {
      left: revA,
      right: revB,
      observation,
      cases: expenseCases,
    });
    expect(aToB.isError).toBe(false);
    expect(aToB.data.report).toMatchObject({
      status: "complete",
      total: 32,
      equal: 31,
      changed: 1,
      unavailable: 0,
    });
    expect(aToB.data.report.witnesses.map((w: { caseId: string }) => w.caseId)).toEqual(["meals:10000"]);

    const baseToBase = await callTool(client, "semantic_compare", {
      left: baseRev,
      right: baseRev,
      observation,
      cases: expenseCases,
    });
    expect(baseToBase.isError).toBe(false);
    expect(baseToBase.data.report).toMatchObject({
      status: "complete",
      total: 32,
      equal: 32,
      changed: 0,
      unavailable: 0,
    });

    // 5. Discard revA and verify it can no longer be inspected or compared
    const discarded = await callTool(client, "semantic_discard", { revision: revA });
    expect(discarded.isError).toBe(false);
    expect(discarded.data).toMatchObject({
      ok: true,
      revisionId: revA.id,
      discarded: true,
      diagnostics: [],
    });

    const inspectAfterDiscard = await callTool(client, "semantic_inspect", { revision: revA });
    expect(inspectAfterDiscard.isError).toBe(true);
    expect(inspectAfterDiscard.data).toMatchObject({
      ok: false,
      code: "semantic/unknown-revision",
    });

    const compareAfterDiscard = await callTool(client, "semantic_compare", {
      left: baseRev,
      right: revA,
      observation,
      cases: expenseCases.slice(0, 2),
    });
    expect(compareAfterDiscard.isError).toBe(true);
    expect(compareAfterDiscard.data).toMatchObject({
      ok: false,
      code: "semantic/unknown-revision",
    });
  }, 60_000);

  test("normalizes logical module IDs so host root paths never leak into graphDigest", async () => {
    const abi1 = new JsonAbi();
    const abi2 = new JsonAbi();
    const srv1 = await createMcpServer(abi1, { root: dir });
    const srv2 = await createMcpServer(abi2, { root: dir2 });
    const [c1T, s1T] = InMemoryTransport.createLinkedPair();
    const [c2T, s2T] = InMemoryTransport.createLinkedPair();
    const c1 = new Client({ name: "c1", version: "1.0.0" });
    const c2 = new Client({ name: "c2", version: "1.0.0" });
    await Promise.all([srv1.server.connect(s1T), c1.connect(c1T), srv2.server.connect(s2T), c2.connect(c2T)]);
    try {
      const p1 = await callTool(c1, "semantic_pin", { path: "expense/observe.lisp" });
      const p2 = await callTool(c2, "semantic_pin", { path: "expense/observe.lisp" });
      expect(p1.data.ok).toBe(true);
      expect(p2.data.ok).toBe(true);
      expect(p1.data.revision.graphDigest).toBe(p2.data.revision.graphDigest);
      expect(p1.data.revision.profileDigest).toBe(p2.data.revision.profileDigest);
      expect(p1.data.moduleIds).toEqual(p2.data.moduleIds);
    } finally {
      await Promise.all([c1.close(), c2.close(), srv1.close(), srv2.close()]);
    }
  });

  test("rejects path escapes on entry paths, symlinks, transitive imports, manifests, prelude paths, and in-memory IDs", async () => {
    // 1. Direct outside path (absolute and relative)
    for (const badPath of [join(outside, "secret.lisp"), relative(dir, join(outside, "secret.lisp")), "escape.lisp"]) {
      const res = await callTool(client, "semantic_pin", { path: badPath });
      expect(res.isError, `path=${badPath}`).toBe(true);
      expect(res.data, `path=${badPath}`).toMatchObject({ ok: false, code: "semantic/path-escape" });
      expect(JSON.stringify(res.data)).not.toContain(outside);
    }

    // 2. Transitive relative imports escaping root (via symlink and via ../)
    for (const badImportFile of ["bad-import-symlink.lisp", "bad-import-relative.lisp"]) {
      const res = await callTool(client, "semantic_pin", { path: badImportFile });
      expect(res.isError, `file=${badImportFile}`).toBe(true);
      expect(res.data, `file=${badImportFile}`).toMatchObject({ ok: false, code: "semantic/path-escape" });
      expect(JSON.stringify(res.data)).not.toContain(outside);
    }

    // 3. Manifest dependency escaping root
    const badPkg = await callTool(client, "semantic_pin", { path: "bad-pkg/main.lisp" });
    expect(badPkg.isError).toBe(true);
    expect(badPkg.data).toMatchObject({ ok: false, code: "semantic/path-escape" });

    // 4. Prelude path escaping root
    for (const badPrelude of ["escape-prelude.lisp", join(outside, "evil-prelude.lisp")]) {
      const res = await callTool(client, "semantic_pin", {
        path: "expense/observe.lisp",
        preludePaths: [badPrelude],
      });
      expect(res.isError, `prelude=${badPrelude}`).toBe(true);
      expect(res.data, `prelude=${badPrelude}`).toMatchObject({ ok: false, code: "semantic/path-escape" });
    }

    // 5. In-memory module IDs with absolute paths or .. traversal
    const absInMemory = await callTool(client, "semantic_pin", {
      entryModuleId: "/etc/passwd",
      modules: [{ sourceId: "/etc/passwd", source: "(export x)\n(define x 1)" }],
    });
    expect(absInMemory.isError).toBe(true);
    expect(absInMemory.data).toMatchObject({ ok: false, code: "semantic/path-escape" });

    const traversalInMemory = await callTool(client, "semantic_pin", {
      entryModuleId: "main.lisp",
      modules: [
        { sourceId: "main.lisp", source: "(export x)\n(define x 1)" },
        { sourceId: "../outside.lisp", source: "(export y)\n(define y 2)" },
      ],
    });
    expect(traversalInMemory.isError).toBe(true);
    expect(traversalInMemory.data).toMatchObject({ ok: false, code: "semantic/path-escape" });
  });

  test("rejects malformed inputs, stale digests, and unsupported values without crashing the server", async () => {
    // Missing required fields / ambiguous pin inputs
    expect((await callTool(client, "semantic_pin", {})).isError).toBe(true);
    expect(
      (
        await callTool(client, "semantic_pin", {
          path: "expense/observe.lisp",
          entryModuleId: "expense/observe.lisp",
          modules: [{ sourceId: "expense/observe.lisp", source: "1" }],
        })
      ).isError,
    ).toBe(true);
    expect((await callTool(client, "semantic_inspect", {})).isError).toBe(true);
    expect((await callTool(client, "semantic_try", { base: { id: "x", graphDigest: "g", profileDigest: "p" }, edits: [] })).isError).toBe(true);
    expect((await callTool(client, "semantic_discard", {})).isError).toBe(true);

    // Pin a valid in-memory graph to test stale handles & compare validation
    const pinned = await callTool(client, "semantic_pin", {
      session: "malformed-test",
      entryModuleId: "m.lisp",
      modules: [{ sourceId: "m.lisp", source: "(export inc)\n(: inc (-> Int Int))\n(define inc [x] (+ x 1))" }],
    });
    expect(pinned.data.ok).toBe(true);
    const rev = pinned.data.revision;

    // Tampered graphDigest -> semantic/stale-revision
    const tampered = await callTool(client, "semantic_inspect", {
      session: "malformed-test",
      revision: { ...rev, graphDigest: "graph:v1:" + "0".repeat(64) },
    });
    expect(tampered.isError).toBe(true);
    expect(tampered.data).toMatchObject({ ok: false, code: "semantic/stale-revision" });

    // Stale expectedSourceDigest on semantic_try -> semantic/stale-revision
    const staleTry = await callTool(client, "semantic_try", {
      session: "malformed-test",
      base: rev,
      edits: [
        {
          kind: "replace-source",
          moduleId: "m.lisp",
          expectedSourceDigest: "sha256:" + "f".repeat(64),
          source: "(export inc)\n(: inc (-> Int Int))\n(define inc [x] (+ x 2))",
        },
      ],
    });
    expect(staleTry.isError).toBe(true);
    expect(staleTry.data).toMatchObject({ ok: false, code: "semantic/stale-revision" });

    // Empty corpus -> semantic/empty-corpus
    const emptyCorpus = await callTool(client, "semantic_compare", {
      session: "malformed-test",
      left: rev,
      right: rev,
      observation: { moduleId: "m.lisp", exportName: "inc" },
      cases: [],
    });
    expect(emptyCorpus.isError).toBe(true);
    expect(emptyCorpus.data).toMatchObject({ ok: false, code: "semantic/empty-corpus" });

    // Unsupported value kind -> semantic/unsupported-value
    const badValue = await callTool(client, "semantic_compare", {
      session: "malformed-test",
      left: rev,
      right: rev,
      observation: { moduleId: "m.lisp", exportName: "inc" },
      cases: [{ id: "c1", args: [{ kind: "function", valueRef: "f1" }] }],
    });
    expect(badValue.isError).toBe(true);
    expect(badValue.data).toMatchObject({ ok: false, code: "semantic/unsupported-value" });

    // Unknown named session -> semantic/invalid-request (never falls back to default)
    const unknownSession = await callTool(client, "semantic_inspect", {
      session: "does-not-exist",
      revision: rev,
    });
    expect(unknownSession.isError).toBe(true);
    expect(unknownSession.data).toMatchObject({ ok: false, code: "semantic/invalid-request" });
  });

  test("isolates sessions across MCP connections sharing a host and releases sessions on disconnect", async () => {
    const sharedAbi = new JsonAbi();
    const srvA = await createMcpServer(sharedAbi, { root: dir });
    const srvB = await createMcpServer(sharedAbi, { root: dir });
    const [clientATransport, serverATransport] = InMemoryTransport.createLinkedPair();
    const [clientBTransport, serverBTransport] = InMemoryTransport.createLinkedPair();
    const clientA = new Client({ name: "client-a", version: "1.0.0" });
    const clientB = new Client({ name: "client-b", version: "1.0.0" });

    await Promise.all([
      srvA.server.connect(serverATransport),
      clientA.connect(clientATransport),
      srvB.server.connect(serverBTransport),
      clientB.connect(clientBTransport),
    ]);

    try {
      const pinnedA = await callTool(clientA, "semantic_pin", {
        entryModuleId: "a.lisp",
        modules: [{ sourceId: "a.lisp", source: "(export f)\n(: f (-> Int Int))\n(define f [x] (+ x 1))" }],
      });
      expect(pinnedA.data.ok).toBe(true);
      const revA = pinnedA.data.revision;
      const sessionIdsA = srvA.semanticSessionIds();
      expect(sessionIdsA.length).toBe(1);

      // Client B (before pinning anything) cannot inspect or discard Client A's handle
      const foreignBeforePin = await callTool(clientB, "semantic_inspect", { revision: revA });
      expect(foreignBeforePin.isError).toBe(true);
      expect(foreignBeforePin.data).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

      // Client B pins its own graph -> gets its own distinct session on sharedAbi
      const pinnedB = await callTool(clientB, "semantic_pin", {
        entryModuleId: "b.lisp",
        modules: [{ sourceId: "b.lisp", source: "(export g)\n(: g (-> Int Int))\n(define g [x] (* x 2))" }],
      });
      expect(pinnedB.data.ok).toBe(true);
      const sessionIdsB = srvB.semanticSessionIds();
      expect(sessionIdsB.length).toBe(1);
      expect(sessionIdsB[0]).not.toBe(sessionIdsA[0]);

      // Client B still cannot access or discard Client A's handle on the shared TsLanguageHost
      const foreignAfterPin = await callTool(clientB, "semantic_inspect", { revision: revA });
      expect(foreignAfterPin.isError).toBe(true);
      expect(foreignAfterPin.data).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

      const foreignTry = await callTool(clientB, "semantic_try", {
        base: revA,
        edits: [{ kind: "replace-source", moduleId: "a.lisp", source: "(export f)\n(: f (-> Int Int))\n(define f [x] (+ x 2))" }],
      });
      expect(foreignTry.isError).toBe(true);
      expect(foreignTry.data).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

      const foreignCompare = await callTool(clientB, "semantic_compare", {
        left: revA,
        right: pinnedB.data.revision,
        observation: { moduleId: "a.lisp", exportName: "f" },
        cases: [{ id: "c1", args: [{ kind: "int", value: 1 }] }],
      });
      expect(foreignCompare.isError).toBe(true);
      expect(foreignCompare.data).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

      const foreignDistinguish = await callTool(clientB, "semantic_distinguish", {
        left: revA,
        right: pinnedB.data.revision,
        observation: { moduleId: "a.lisp", exportName: "f" },
        argDomains: [{ kind: "int", min: 0 }],
      });
      expect(foreignDistinguish.isError).toBe(true);
      expect(foreignDistinguish.data).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

      const foreignPropose = await callTool(clientB, "semantic_propose", {
        base: revA,
        candidate: pinnedB.data.revision,
        observation: { moduleId: "a.lisp", exportName: "f" },
        comparison: {},
        cases: [],
      });
      expect(foreignPropose.isError).toBe(true);
      expect(foreignPropose.data).toMatchObject({ ok: false, code: "semantic/unknown-revision" });

      const foreignDiscard = await callTool(clientB, "semantic_discard", { revision: revA });
      expect(foreignDiscard.isError).toBe(false);
      expect(foreignDiscard.data).toMatchObject({ ok: true, revisionId: revA.id, discarded: false });

      // Client A's handle is still intact after Client B's discard attempt
      const stillAliveA = await callTool(clientA, "semantic_inspect", { revision: revA });
      expect(stillAliveA.isError).toBe(false);
      expect(stillAliveA.data.ok).toBe(true);

      // Verify Client A's session is live before disconnect
      const infoBefore = await sharedAbi.host.sessionInfo({ sessionId: sessionIdsA[0]! });
      expect(infoBefore.sessionId).toBe(sessionIdsA[0]);

      // Disconnect Client A -> session is released/closed on sharedAbi.host
      await clientA.close();
      await srvA.close();
      expect(srvA.semanticSessionIds()).toEqual([]);
      await expect(sharedAbi.host.sessionInfo({ sessionId: sessionIdsA[0]! })).rejects.toThrow();

      // Client B's session remains unaffected and functional
      const inspectB = await callTool(clientB, "semantic_inspect", { revision: pinnedB.data.revision });
      expect(inspectB.data.ok).toBe(true);
    } finally {
      await Promise.allSettled([clientA.close(), clientB.close(), srvA.close(), srvB.close()]);
    }
  });

  test("enforces bounded output truncation on semantic_inspect and semantic_compare without altering changed count", async () => {
    const pinned = await callTool(client, "semantic_pin", {
      session: "truncation-test",
      path: "expense/observe.lisp",
    });
    expect(pinned.data.ok).toBe(true);
    const baseRev = pinned.data.revision;

    // 1. semantic_inspect truncation via tight maxBytes
    const fullInspect = await callTool(client, "semantic_inspect", {
      session: "truncation-test",
      revision: baseRev,
    });
    expect(fullInspect.data.ok).toBe(true);
    expect(fullInspect.data.definitions.length).toBeGreaterThan(2);

    const tinyInspect = await callTool(client, "semantic_inspect", {
      session: "truncation-test",
      revision: baseRev,
      maxBytes: 256,
    });
    expect(tinyInspect.isError).toBe(false);
    expect(tinyInspect.data.ok).toBe(true);
    expect(tinyInspect.data.truncated).toBe(true);
    expect(tinyInspect.data.definitions.length).toBeLessThan(fullInspect.data.definitions.length);

    // 2. semantic_compare truncation via maxWitnesses and via maxOutputBytes
    const tryA = await callTool(client, "semantic_try", {
      session: "truncation-test",
      base: baseRev,
      edits: [{ kind: "replace-source", moduleId: "expense/policy.lisp", source: candidateAPolicy }],
    });
    expect(tryA.data.ok).toBe(true);
    const revA = tryA.data.revision;

    const observation = { moduleId: "expense/observe.lisp", exportName: "observe-alice-sample" };

    const witnessLimited = await callTool(client, "semantic_compare", {
      session: "truncation-test",
      left: baseRev,
      right: revA,
      observation,
      cases: expenseCases,
      limits: { maxWitnesses: 1 },
    });
    expect(witnessLimited.isError).toBe(false);
    expect(witnessLimited.data.report).toMatchObject({
      status: "complete",
      total: 32,
      changed: 3,
      truncated: true,
    });
    expect(witnessLimited.data.report.witnesses).toHaveLength(1);

    const byteLimited = await callTool(client, "semantic_compare", {
      session: "truncation-test",
      left: baseRev,
      right: revA,
      observation,
      cases: expenseCases,
      maxOutputBytes: 900,
    });
    expect(byteLimited.isError).toBe(false);
    expect(byteLimited.data.report).toMatchObject({
      status: "complete",
      total: 32,
      changed: 3,
      truncated: true,
    });
    expect(byteLimited.data.report.witnesses.length).toBeLessThan(3);
  }, 60_000);

  test("keeps legacy MCP tools (check, run, list_branches, get_snapshot, diff_snapshots) intact", async () => {
    expect((await callTool(client, "check", { source: "(+ 1 2)" })).data).toMatchObject({
      ok: true,
      type: "Int",
      diagnostics: [],
    });
    expect((await callTool(client, "run", { source: "(+ 20 22)" })).data).toMatchObject({
      ok: true,
      printed: "42",
      type: "Int",
    });

    const branches = await callTool(client, "list_branches", {});
    expect(branches.isError).toBe(false);
    expect(branches.data.ok).toBe(true);

    const snap = await callTool(client, "get_snapshot", { branch: "main" });
    expect(snap.isError).toBe(false);
    expect(snap.data.ok).toBe(true);
    const headHash = snap.data.snapshot.hash;
    expect(typeof headHash).toBe("string");

    // Structural diff_snapshots still works identically on snapshot hashes
    const diff = await callTool(client, "diff_snapshots", { from: headHash, to: headHash });
    expect(diff.isError).toBe(false);
    expect(diff.data).toMatchObject({
      ok: true,
      diagnostics: [],
    });
    expect(diff.data.diff).toBeDefined();
  });

  test("semantic_distinguish discovers withheld meals:10000 witness between Candidate A (> 10000) and Candidate B (>= 10000) without 10000 in seedCases", async () => {
    const pinned = await callTool(client, "semantic_pin", {
      session: "distinguish-test",
      path: "expense/observe.lisp",
      label: "expense-base",
    });
    expect(pinned.isError).toBe(false);
    const baseRev = pinned.data.revision;

    const tryA = await callTool(client, "semantic_try", {
      session: "distinguish-test",
      base: baseRev,
      label: "candidate-a",
      edits: [{ kind: "replace-source", moduleId: "expense/policy.lisp", source: candidateAPolicy }],
    });
    expect(tryA.isError).toBe(false);
    const revA = tryA.data.revision;

    const tryB = await callTool(client, "semantic_try", {
      session: "distinguish-test",
      base: baseRev,
      label: "candidate-b",
      edits: [{ kind: "replace-source", moduleId: "expense/policy.lisp", source: candidateBPolicy }],
    });
    expect(tryB.isError).toBe(false);
    const revB = tryB.data.revision;

    const observation = { moduleId: "expense/observe.lisp", exportName: "observe-alice-sample" };
    const withheldCases = createExpenseCasesWithout(10000).map((c) => ({ id: c.id, args: c.args }));
    expect(withheldCases.some((c) => c.id === "meals:10000")).toBe(false);

    // Fixed-corpus comparison without 10000 reports 0 changes
    const fixedCompare = await callTool(client, "semantic_compare", {
      session: "distinguish-test",
      left: revA,
      right: revB,
      observation,
      cases: withheldCases,
    });
    expect(fixedCompare.isError).toBe(false);
    expect(fixedCompare.data.report).toMatchObject({
      status: "complete",
      total: 28,
      changed: 0,
    });

    const argDomains = [
      { kind: "int", min: 0 },
      {
        kind: "finite",
        values: EXPENSE_CATEGORIES.map((category) => ({ kind: "string", value: category })),
      },
    ];

    // Bounded witness search discovers meals:10000 without 10000 in seedCases
    const distinguished = await callTool(client, "semantic_distinguish", {
      session: "distinguish-test",
      left: revA,
      right: revB,
      observation,
      argDomains,
      seedCases: withheldCases,
    });
    expect(distinguished.isError).toBe(false);
    expect(distinguished.data.ok).toBe(true);
    expect(distinguished.data.truncated).toBe(false);
    expect(distinguished.data.report).toMatchObject({
      version: 1,
      scope: "generated",
      status: "complete",
    });
    expect(distinguished.data.report.extractedBoundaries[0]).toMatchObject({
      value: 10000,
      differsBetweenRevisions: true,
      leftOperators: [">"],
      rightOperators: [">="],
    });
    expect(distinguished.data.report.smallestObservedWitness).toMatchObject({
      args: [
        { kind: "int", value: 10000 },
        { kind: "string", value: "meals" },
      ],
      shrunk: false,
    });
    expect(distinguished.data.report.report.changed).toBe(1);

    // Bounded output truncation via maxOutputBytes
    const truncatedDistinguish = await callTool(client, "semantic_distinguish", {
      session: "distinguish-test",
      left: revA,
      right: revB,
      observation,
      argDomains,
      seedCases: withheldCases,
      maxOutputBytes: 1200,
    });
    expect(truncatedDistinguish.isError).toBe(false);
    expect(truncatedDistinguish.data.ok).toBe(true);
    expect(truncatedDistinguish.data.truncated).toBe(true);
    expect(truncatedDistinguish.data.report.smallestObservedWitness).toMatchObject({
      args: [
        { kind: "int", value: 10000 },
        { kind: "string", value: "meals" },
      ],
    });
    expect(truncatedDistinguish.data.report.generatedCases.length).toBeLessThan(
      distinguished.data.report.generatedCases.length,
    );
  }, 60_000);

  test("semantic_propose exports exportOnly review proposal with zero writes, rejects stale proposals after re-pinning, and rejects silent requirement rewrites (policy-test.lisp)", async () => {
    const snapBefore = await callTool(client, "get_snapshot", { branch: "main" });
    const headHashBefore = snapBefore.data.snapshot.hash;
    const diskBefore = readFileSync(join(dir, "expense/policy.lisp"), "utf8");

    const pinned = await callTool(client, "semantic_pin", {
      session: "propose-test",
      path: "expense/observe.lisp",
      label: "expense-base",
    });
    expect(pinned.isError).toBe(false);
    const baseRev = pinned.data.revision;

    const tryA = await callTool(client, "semantic_try", {
      session: "propose-test",
      base: baseRev,
      label: "candidate-a",
      edits: [{ kind: "replace-source", moduleId: "expense/policy.lisp", source: candidateAPolicy }],
    });
    expect(tryA.isError).toBe(false);
    const revA = tryA.data.revision;

    const observation = { moduleId: "expense/observe.lisp", exportName: "observe-alice-sample" };
    const compared = await callTool(client, "semantic_compare", {
      session: "propose-test",
      left: baseRev,
      right: revA,
      observation,
      cases: expenseCases,
    });
    expect(compared.isError).toBe(false);
    const compareReport = compared.data.report;

    // 1. Build mode: export read-only review proposal
    const proposed = await callTool(client, "semantic_propose", {
      session: "propose-test",
      base: baseRev,
      candidate: revA,
      observation,
      comparison: compareReport,
      cases: expenseCases,
      distinguishingCaseId: "meals:10000",
      ownerQuestion: "Should a $100.00 meal require manager approval?",
      ownerAnswer: {
        answer: "No, strictly above $100.00 (> 10000 cents).",
        chosenCandidateLabel: "candidate-a",
      },
    });
    expect(proposed.isError).toBe(false);
    expect(proposed.data).toMatchObject({
      ok: true,
      truncated: false,
      validation: { ok: true, exportOnly: true },
      diagnostics: [],
    });
    const proposal = proposed.data.proposal;
    expect(proposal).toMatchObject({
      version: 1,
      exportOnly: true,
      proposalDigest: expect.stringMatching(/^proposal:v1:/u),
      base: baseRev,
      candidate: revA,
      transactionHandoff: {
        mode: "export-only",
        requiresRevalidation: true,
        mutatesStore: false,
      },
    });
    expect(proposal.distinguishingWitness?.caseId).toBe("meals:10000");

    // Zero disk or branch writes
    expect(readFileSync(join(dir, "expense/policy.lisp"), "utf8")).toBe(diskBefore);
    const snapAfter = await callTool(client, "get_snapshot", { branch: "main" });
    expect(snapAfter.data.snapshot.hash).toBe(headHashBefore);

    // 2. Validate mode: succeeds against matching live base/candidate
    const validated = await callTool(client, "semantic_propose", {
      session: "propose-test",
      base: baseRev,
      candidate: revA,
      validateProposal: proposal,
    });
    expect(validated.isError).toBe(false);
    expect(validated.data).toMatchObject({
      ok: true,
      validation: { ok: true, exportOnly: true },
      truncated: false,
    });
    expect(validated.data.proposal).toBeUndefined();

    // 3. Stale proposal rejection after re-pinning an altered base
    const alteredBasePolicy = `${basePolicy}\n;; base moved forward\n`;
    const repinnedBase = await callTool(client, "semantic_pin", {
      session: "propose-test",
      entryModuleId: "expense/observe.lisp",
      modules: [
        { sourceId: "expense/observe.lisp", source: observeSource },
        { sourceId: "expense/policy.lisp", source: alteredBasePolicy },
      ],
      label: "expense-base-v2",
    });
    expect(repinnedBase.isError).toBe(false);

    const staleCheck = await callTool(client, "semantic_propose", {
      session: "propose-test",
      base: repinnedBase.data.revision,
      candidate: revA,
      validateProposal: proposal,
    });
    expect(staleCheck.isError).toBe(true);
    expect(staleCheck.data).toMatchObject({
      ok: false,
      code: "semantic/stale-proposal",
      validation: { ok: false },
    });

    // 4. Reject silent requirement rewrites (policy-test.lisp)
    const testModuleBase = '(import "./policy.lisp" [required-approvals])\n(export test-ok)\n(define test-ok true)\n';
    const testModuleRewritten = '(import "./policy.lisp" [required-approvals])\n(export test-ok)\n(define test-ok false)\n';
    const pinnedWithTests = await callTool(client, "semantic_pin", {
      session: "propose-req-test",
      entryModuleId: "expense/observe.lisp",
      modules: [
        { sourceId: "expense/observe.lisp", source: observeSource },
        { sourceId: "expense/policy.lisp", source: basePolicy },
        { sourceId: "expense/policy-test.lisp", source: testModuleBase },
      ],
    });
    expect(pinnedWithTests.isError).toBe(false);
    const baseWithTests = pinnedWithTests.data.revision;

    const tryRewriteTest = await callTool(client, "semantic_try", {
      session: "propose-req-test",
      base: baseWithTests,
      edits: [
        { kind: "replace-source", moduleId: "expense/policy.lisp", source: candidateAPolicy },
        { kind: "replace-source", moduleId: "expense/policy-test.lisp", source: testModuleRewritten },
      ],
    });
    expect(tryRewriteTest.isError).toBe(false);
    const candRewriteTest = tryRewriteTest.data.revision;

    const compareWithTests = await callTool(client, "semantic_compare", {
      session: "propose-req-test",
      left: baseWithTests,
      right: candRewriteTest,
      observation,
      cases: expenseCases,
    });
    expect(compareWithTests.isError).toBe(false);

    const rejectedRewrite = await callTool(client, "semantic_propose", {
      session: "propose-req-test",
      base: baseWithTests,
      candidate: candRewriteTest,
      observation,
      comparison: compareWithTests.data.report,
      cases: expenseCases,
    });
    expect(rejectedRewrite.isError).toBe(true);
    expect(rejectedRewrite.data).toMatchObject({
      ok: false,
      code: "semantic/requirement-rewrite-rejected",
    });

    // 5. Bounded output truncation via maxOutputBytes
    const truncatedPropose = await callTool(client, "semantic_propose", {
      session: "propose-test",
      base: baseRev,
      candidate: revA,
      observation,
      comparison: compareReport,
      cases: expenseCases,
      maxOutputBytes: 900,
    });
    expect(truncatedPropose.isError).toBe(false);
    expect(truncatedPropose.data).toMatchObject({
      ok: true,
      truncated: true,
      proposalOmitted: true,
      exportOnly: true,
      validation: { ok: true },
    });
    expect(truncatedPropose.data.proposal).toBeUndefined();
    expect(typeof truncatedPropose.data.proposalDigest).toBe("string");
    expect(truncatedPropose.data.summary).toMatchObject({
      comparisonDigest: compareReport.comparisonDigest,
    });
  }, 60_000);
});
