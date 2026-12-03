import { describe, expect, test, vi } from "vitest";
import worker, { ReplSession } from "./worker";

/** Durable Object storage in memory; objects are recreated from it to simulate eviction. */
function storage() {
  const data = new Map<string, unknown>();
  let puts = 0;
  return {
    data,
    get puts() { return puts; },
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined; },
    async put(key: string, value: unknown) { puts++; data.set(key, structuredClone(value)); },
    async delete(key: string) { return data.delete(key); },
    async deleteAll() { data.clear(); },
    async list<T>(options: { prefix: string }) { return new Map([...data].filter(([key]) => key.startsWith(options.prefix)).map(([k, v]) => [k, structuredClone(v) as T])); },
    async setAlarm() {},
  };
}

function env() {
  const stores = new Map<string, ReturnType<typeof storage>>();
  const objects = new Map<string, ReplSession>();
  const namespace = {
    idFromName: (name: string) => name,
    get: (id: unknown) => ({
      fetch: (input: string, init?: RequestInit) => {
        const name = String(id);
        if (!stores.has(name)) stores.set(name, storage());
        if (!objects.has(name)) objects.set(name, new ReplSession({ storage: stores.get(name)! }));
        return objects.get(name)!.fetch(new Request(input, init));
      },
    }),
  };
  return { ASSETS: { fetch: vi.fn(async () => new Response("MCP docs page")) }, REPL_SESSIONS: namespace, stores, evict: () => objects.clear() };
}

async function rpc(e: ReturnType<typeof env>, method: string, params: unknown, session?: string) {
  const response = await worker.fetch(new Request("https://forma-lang.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...(session ? { "mcp-session-id": session } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), e);
  return { session: response.headers.get("mcp-session-id")!, body: await response.json() as { result: any } };
}
const repl = async (e: ReturnType<typeof env>, session: string, input: string) =>
  (await rpc(e, "tools/call", { name: "repl", arguments: { input } }, session)).body.result;

describe("forma-lang.com/mcp", () => {
  test("serves the docs page to browsers and refuses a server-to-client stream", async () => {
    const e = env();
    expect(await (await worker.fetch(new Request("https://forma-lang.com/mcp", { headers: { accept: "text/html" } }), e)).text()).toBe("MCP docs page");
    expect((await worker.fetch(new Request("https://forma-lang.com/mcp", { headers: { accept: "text/event-stream" } }), e)).status).toBe(405);
  });

  test("keeps a session's REPL across calls and rebuilds it after eviction", async () => {
    const e = env();
    const { session, body } = await rpc(e, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(body.result.serverInfo.name).toBe("forma");
    expect(session).toMatch(/^[0-9a-f-]{36}$/u);
    expect((await rpc(e, "tools/list", {}, session)).body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["repl"]);
    await repl(e, session, ":prelude lang (macro (twice x) `(+ ~x ~x))");
    await repl(e, session, "(define y (twice 5))");
    await repl(e, session, ":effect (error NotFound {:id String})");
    e.evict();
    expect(await repl(e, session, "y")).toMatchObject({ structuredContent: { ok: true, printed: "10" } });
    expect((await repl(e, session, ":program")).structuredContent.source).toBe("(error NotFound {:id String})");
    // Another MCP session sees none of it.
    const other = (await rpc(e, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })).session;
    expect(await repl(e, other, "y")).toMatchObject({ isError: true });
  });

  test("evaluates pure Forma without an unavailable banner, reports in-memory :run in :help, and skips redundant storage writes", async () => {
    const e = env();
    const init = await rpc(e, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const session = init.session;
    expect(init.body.result.instructions).toContain("in-memory against layers defined in the program");
    expect(init.body.result.instructions).toContain("domain-neutral");

    // No misleading unavailable banner when runProgram is wired.
    const first = await repl(e, session, "(+ 1 2)");
    expect(first.content[0].text).not.toContain("unavailable");
    expect(first.content[0].text).not.toContain("This server cannot run programs");
    expect(first.structuredContent).toMatchObject({ ok: true, printed: "3" });
    expect(first.structuredContent.notice).toBeUndefined();

    const help = await repl(e, session, ":help");
    expect(help.content[0].text).toContain("Effect :run executes in-memory against layers defined in the program");
    expect(help.content[0].text).not.toContain("Effect :run is unavailable");

    // :examples reports (runs) accurately when Effect :run is enabled.
    const examples = await repl(e, session, ":examples crud-users");
    expect(examples.content[0].text).toContain("crud-users (runs)");

    // Read-only calls after eviction do not rewrite Durable Object storage.
    e.evict();
    const putsBefore = e.stores.get(session)!.puts;
    const afterEvict = await repl(e, session, ":outline");
    expect(afterEvict.structuredContent.notice).toBeUndefined();
    expect(e.stores.get(session)!.puts).toBe(putsBefore);

    expect((await rpc(e, "tools/call", { name: "repl", arguments: { input: "x".repeat(20_001) } }, session)).body.result).toMatchObject({ isError: true });
  });

  test("executes Effect :run in-memory against layers defined in the session and surfaces missing-layer errors cleanly", async () => {
    const e = env();
    const session = (await rpc(e, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } })).session;

    const added = await repl(e, session, `:effect
      (import "forma:effect" [do bind pure])
      (type User {:id String :name String})
      (error NotFound {:id String})
      (service Users
        (: find (-> String (Effect (Option User)))))
      (: find-user (-> String (Effect User [NotFound] [Users.find])))
      (define find-user [id]
        (do (bind found (Users.find id))
            (match found
              (Some u) (pure u)
              None (fail (NotFound {:id id})))))
      (layer UsersLive
        :provides Users
        (define find [id]
          (if (= id "u-1")
            (succeed (Some {:id "u-1" :name "Ada"}))
            (succeed None))))
    `);
    expect(added.structuredContent).toMatchObject({ ok: true, kept: true });

    // Missing layer surfaces repl/unprovided-requirements cleanly.
    const missingLayer = await repl(e, session, `:run (find-user "u-1")`);
    expect(missingLayer).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        diagnostics: [expect.objectContaining({ code: "repl/unprovided-requirements" })],
      },
    });

    // Providing the in-memory layer executes the Effect program and returns the value.
    const okRun = await repl(e, session, `:run (provide (find-user "u-1") UsersLive)`);
    expect(okRun.isError).toBeUndefined();
    expect(okRun.structuredContent).toMatchObject({
      ok: true,
      exit: "success",
      value: { id: "u-1", name: "Ada" },
    });

    // Typed failure from the in-memory layer surfaces cleanly.
    const failRun = await repl(e, session, `:run (provide (find-user "u-2") UsersLive)`);
    expect(failRun).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        exit: "failure",
        errors: [expect.objectContaining({ _tag: "NotFound", id: "u-2" })],
      },
    });
  });
});
