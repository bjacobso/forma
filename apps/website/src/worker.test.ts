import { describe, expect, test, vi } from "vitest";
import { resolve } from "node:path";
import ts from "typescript";
import { typecheck } from "@formalang/ts/engine";
import { serializablePassResult, timeoutRunResult } from "./engine/protocol";
import { getPipeline, pipelines } from "./pipelines";
import worker from "./worker";
import { FORMA_WORKBENCH_URL } from "./lib/workbenchLocation";

const indexHtml = `<!doctype html>
<html lang="en">
  <head>
    <title>Forma</title>
    <meta name="description" content="Original description" />
    <meta property="og:title" content="Forma" />
    <meta property="og:description" content="Original OG description" />
    <meta property="og:type" content="website" />
    <meta property="og:image" content="/og-image.svg" />
  </head>
  <body><div id="root"></div></body>
</html>`;

describe("forma website worker metadata", () => {
  test.each(["GET", "HEAD"])("redirects the old workbench with %s without fetching assets", async (method) => {
    for (const path of ["/workbench/demo", "/workbench/demo/"]) {
      const env = mockEnv();
      const response = await worker.fetch(new Request(`https://forma-lang.com${path}?example=pricing`, { method }), env);
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(`${FORMA_WORKBENCH_URL}?example=pricing`);
      expect(env.ASSETS.fetch).not.toHaveBeenCalled();
    }
  });
  test.each(["/", "/vision", "/language", "/playground/assets/app.js", "/missing"])("passes %s through to assets", async (path) => {
    const env = mockEnv(new Response("docs or asset"));
    const request = new Request(`https://forma-lang.com${path}`);
    expect(await (await worker.fetch(request, env)).text()).toBe("docs or asset");
    expect(env.ASSETS.fetch).toHaveBeenCalledWith(request);
  });

  test.each(["/playground", "/playground/"])("serves the playground at %s", async (path) => {
    const response = await worker.fetch(new Request(`https://forma-lang.com${path}`), mockEnv());
    expect(await response.text()).toContain("<title>Forma Playground</title>");
  });

  test("redirects old shared demo URLs without losing editor state", async () => {
    const response = await worker.fetch(new Request("https://forma-lang.com/demo/types?source=abc"), mockEnv());
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("https://forma-lang.com/playground/demo/types?source=abc");
  });

  test.each(["/logos", "/logos/"])("redirects %s to the logo exploration page", async (path) => {
    const env = mockEnv();
    const response = await worker.fetch(new Request(`https://forma-lang.com${path}`), env);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://forma-lang.com/playground/logos");
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  test("injects metadata for /playground/logos", async () => {
    const env = mockEnv();
    const response = await worker.fetch(new Request("https://forma-lang.com/playground/logos"), env);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("<title>Forma Logo Exploration</title>");
    expect(html).toContain('<link rel="canonical" href="https://forma-lang.com/playground/logos" />');
    expect(env.ASSETS.fetch).toHaveBeenCalledWith(expect.objectContaining({ url: "https://forma-lang.com/playground/" }));
  });

  test("injects pipeline metadata into cold shared demo routes", async () => {
    const env = mockEnv();

    const response = await worker.fetch(new Request("https://forma-lang.com/playground/demo/types"), env);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("<title>Types Without Writing Types - Forma</title>");
    expect(html).toContain(
      '<meta name="description" content="Infer the shape of a function from how its body uses values." />',
    );
    expect(html).toContain(
      '<meta property="og:title" content="Types Without Writing Types - Forma" />',
    );
    expect(html).toContain('<meta property="og:image" content="https://forma-lang.com/og-image.png" />');
    expect(html).toContain('<link rel="canonical" href="https://forma-lang.com/playground/demo/types" />');
    expect(html).toContain('<meta property="og:url" content="https://forma-lang.com/playground/demo/types" />');
    expect(env.ASSETS.fetch).toHaveBeenCalledWith(expect.objectContaining({ url: "https://forma-lang.com/playground/" }));
  });

  test.each(["/about", "/playground/about"])("redirects retired %s to the language guide", async (path) => {
    const env = mockEnv();
    const response = await worker.fetch(new Request(`https://forma-lang.com${path}`), env);
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("https://forma-lang.com/language");
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  test.each([
    ["/elm", "https://forma-lang.com/effect-ui"],
    ["/elm/", "https://forma-lang.com/effect-ui"],
    ["/elm?ref=docs", "https://forma-lang.com/effect-ui?ref=docs"],
    ["/elm/reference", "https://forma-lang.com/effect-ui/reference"],
    ["/elm/reference/", "https://forma-lang.com/effect-ui/reference"],
  ])("redirects %s to %s with 301", async (path, expected) => {
    const env = mockEnv();
    const response = await worker.fetch(new Request(`https://forma-lang.com${path}`), env);
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe(expected);
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  test.each([
    ["/playground/sandbox/effect", "Effect Sandbox - Forma", "https://forma-lang.com/playground/sandbox/effect"],
    ["/playground/sandbox/effect-ui", "Effect UI Sandbox - Forma", "https://forma-lang.com/playground/sandbox/effect-ui"],
    ["/playground/sandbox/effect-torch", "Effect Torch Sandbox - Forma", "https://forma-lang.com/playground/sandbox/effect-torch"],
    ["/playground/sandbox/effect-pdf", "Effect PDF Sandbox - Forma", "https://forma-lang.com/playground/sandbox/effect-pdf"],
    ["/playground/sandbox/workflows", "Workflows Sandbox - Forma", "https://forma-lang.com/playground/sandbox/workflows"],
    ["/playground/sandbox/ontology", "Ontology Sandbox - Forma", "https://forma-lang.com/playground/sandbox/ontology"],
    ["/playground/sandbox/email", "Email Automation Sandbox - Forma", "https://forma-lang.com/playground/sandbox/email"],
    ["/playground/sandbox/clojure", "Clojure Spellings Sandbox - Forma", "https://forma-lang.com/playground/sandbox/clojure"],
  ])("injects sandbox metadata for %s", async (path, title, canonical) => {
    const env = mockEnv();
    const response = await worker.fetch(new Request(`https://forma-lang.com${path}`), env);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain(`<title>${title}</title>`);
    expect(html).toContain(`<meta property="og:title" content="${title}" />`);
    expect(html).toContain(`<link rel="canonical" href="${canonical}" />`);
    expect(env.ASSETS.fetch).toHaveBeenCalledWith(expect.objectContaining({ url: "https://forma-lang.com/playground/" }));
  });

  test.each([
    ["/feed.xml", "application/atom+xml", "<feed>posts</feed>"],
    ["/sitemap.xml", "application/xml", "<urlset>routes</urlset>"],
    ["/robots.txt", "text/plain", "User-agent: *"],
  ])("serves %s with its discovery content type", async (path, type, body) => {
    const response = await worker.fetch(new Request(`https://forma-lang.com${path}`), mockEnv(new Response(body)));
    expect(response.headers.get("content-type")).toBe(`${type}; charset=utf-8`);
    expect(await response.text()).toBe(body);
  });

  test("serves a cold custom playground with social metadata", async () => {
    const env = mockEnv();
    const response = await worker.fetch(new Request("https://forma-lang.com/playground/custom"), env);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('<meta property="og:title" content="Build and share a Forma DSL" />');
    expect(env.ASSETS.fetch).toHaveBeenCalledWith(expect.objectContaining({ url: "https://forma-lang.com/playground/" }));
  });

  test("serves the cold reading editor route", async () => {
    const env = mockEnv();
    const response = await worker.fetch(new Request("https://forma-lang.com/playground/read?example=effect"), env);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<title>Reading Forma</title>");
    expect(env.ASSETS.fetch).toHaveBeenCalledWith(expect.objectContaining({ url: "https://forma-lang.com/playground/" }));
    for (const path of ["/playground/read/snippets", "/playground/embed/read?example=cluster"]) {
      const page = await worker.fetch(new Request(`https://forma-lang.com${path}`), mockEnv());
      expect(await page.text()).toContain("<title>Forma reader snippets</title>");
    }
  });

  test("passes non-document routes through to assets", async () => {
    const env = mockEnv(new Response("asset"));

    const response = await worker.fetch(new Request("https://forma-lang.com/assets/app.js"), env);

    expect(await response.text()).toBe("asset");
    expect(env.ASSETS.fetch).toHaveBeenCalledWith(expect.objectContaining({ url: "https://forma-lang.com/assets/app.js" }));
  });
});

describe("compiler worker protocol", () => {
  test("turns watchdog expiry into an evaluate diagnostic result", () => {
    const result = timeoutRunResult(
      {
        id: 7,
        sourceId: "demo",
        source: "(loop)",
        passes: ["parse", "expand", "typecheck", "evaluate"],
      },
      2_000,
    );

    expect(result.stoppedAt).toBe("evaluate");
    expect(result.diagnostics).toMatchObject([
      {
        code: "WorkerTimeout",
        severity: "error",
        phase: "evaluate",
        message: "evaluate timed out after 2 seconds.",
      },
    ]);
    expect(result.passResults).toMatchObject([
      {
        pass: "evaluate",
        sourceId: "demo",
        printed: "Evaluation timed out.",
        durationMs: 2_000,
      },
    ]);
  });

  test("attaches timeout diagnostics to the last requested pass", () => {
    const result = timeoutRunResult(
      {
        id: 8,
        sourceId: "types",
        source: "(fn [x] x)",
        passes: ["parse", "expand", "typecheck"],
      },
      2_000,
    );

    expect(result.stoppedAt).toBe("typecheck");
    expect(result.passResults[0]).toMatchObject({
      pass: "typecheck",
      display: "Timed out",
    });
    expect(result.diagnostics[0]).toMatchObject({
      code: "WorkerTimeout",
      phase: "typecheck",
    });
  });

  test("removes evaluator env before worker postMessage", () => {
    const result = serializablePassResult({
      pass: "evaluate",
      sourceId: "grades",
      diagnostics: [],
      durationMs: 1,
      value: ["A", "B"],
      printed: "[\"A\" \"B\"]",
      env: { builtin: () => "not cloneable" },
    } as never);

    expect("env" in result).toBe(false);
    expect(result).toMatchObject({
      pass: "evaluate",
      value: ["A", "B"],
      printed: "[\"A\" \"B\"]",
    });
    expect(() => structuredClone(result)).not.toThrow();
  });

  test("keeps printed output when evaluate value itself is not cloneable", () => {
    const result = serializablePassResult({
      pass: "evaluate",
      sourceId: "fn",
      diagnostics: [],
      durationMs: 1,
      value: () => "not cloneable",
      printed: "#<function>",
    } as never);

    expect(result).toMatchObject({
      pass: "evaluate",
      value: null,
      printed: "#<function>",
    });
    expect(() => structuredClone(result)).not.toThrow();
  });
});

describe("pipeline registry", () => {
  test("shows the actual thread-last prelude macro in the pipes demo", () => {
    const pipeline = getPipeline("pipes");

    expect(pipeline.context?.code).toMatch(/\(macro\s+\(->> x forms \.\.\.\)/);
    expect(pipeline.context?.code).toContain("threaded");
  });

  test("generates the Effect Schema target from Forma schema declarations", () => {
    const pipeline = getPipeline("effect-schema");

    expect(pipeline.preview?.output).toContain('import { Schema } from "effect";');
    expect(pipeline.preview?.output).toContain("export const CheckoutLineSchema = Schema.Struct");
    expect(pipeline.preview?.output).toContain("cart-id");
    expect(pipeline.preview?.output).toContain("Schema.Array(CheckoutLineSchema)");
  });

  test("generates the Effect TypeScript target from mechanics service declarations", () => {
    const pipeline = getPipeline("effect-ts");

    expect(pipeline.source).toContain("(service CartRepo");
    expect(pipeline.source).toContain("(define checkout [request]");
    expect(pipeline.preview?.output).toContain('import { Context, Effect, Schema } from "effect";');
    expect(pipeline.preview?.output).toContain('export const CartId = Schema.String.pipe(Schema.brand("CartId"));');
    expect(pipeline.preview?.output).toContain("export type CustomerId = typeof CustomerId.Type;");
    expect(pipeline.preview?.output).toContain("export const CheckoutRequest = Schema.Struct({");
    expect(pipeline.preview?.output).toContain('"cart-id": CartId,');
    expect(pipeline.preview?.output).toContain("coupon: Schema.optionalKey(Schema.String),");
    expect(pipeline.preview?.output).toContain("export class CheckoutRejected extends Schema.TaggedError<CheckoutRejected>()");
    expect(pipeline.preview?.output).toContain("export class CartRepo extends Context.Service<");
    expect(pipeline.preview?.output).toContain("const cart = yield* cartRepo.load(request);");
    expect(pipeline.preview?.output).toContain("Effect.gen(function* ()");
  });

  test.each(["effect-schema", "effect-ts"])("emits %s code accepted by Effect 4", (id) => {
    const code = getPipeline(id).preview?.output;
    expect(code).toBeDefined();
    if (!code) return;

    const file = resolve(import.meta.dirname, `generated-${id}.ts`);
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      noEmit: true,
    };
    const host = ts.createCompilerHost(options);
    const originalGetSourceFile = host.getSourceFile;
    host.getSourceFile = (name, languageVersionOrOptions, onError, shouldCreateNewSourceFile) =>
      name === file
        ? ts.createSourceFile(name, code, ts.ScriptTarget.ESNext)
        : originalGetSourceFile(name, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host));
    expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))).toEqual([]);
  }, 30_000);

  test("typechecks the Effect TypeScript pipeline without diagnostics", () => {
    const pipeline = getPipeline("effect-ts");
    const result = typecheck({
      sourceId: pipeline.id,
      source: pipeline.source,
      result: "per-expression",
    });

    expect(result.diagnostics).toEqual([]);
  });

  test("orders domain-language examples before the core language", () => {
    expect(pipelines.map((pipeline) => `${pipeline.group}:${pipeline.id}`)).toEqual([
      "domain:entities",
      "domain:contracts",
      "domain:effect-ts",
      "domain:effect-schema",
      "domain:metakit",
      "core:full-pipeline",
      "core:types",
      "core:gadt-state-machine",
      "core:pipes",
      "core:hello",
    ]);
  });

  test("keeps retired grades links on the complete pipeline", () => {
    expect(getPipeline("grades").id).toBe("full-pipeline");
  });

  test("strips inline code from pipeline metadata", async () => {
    const response = await worker.fetch(new Request("https://forma-lang.com/playground/demo/pipes"), mockEnv());
    const html = await response.text();

    expect(html).toContain(
      '<meta name="description" content="-&gt;&gt; is a prelude macro, not syntax, so it expands away before typechecking." />',
    );
  });

  test("defers the Alchemy infrastructure preview", () => {
    expect(pipelines.map((pipeline) => pipeline.id)).not.toContain("alchemy");
  });

  test("injects MetaKit pipeline metadata on cold demo route", async () => {
    const response = await worker.fetch(new Request("https://forma-lang.com/playground/demo/metakit"), mockEnv());
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain("<title>MetaKit Rules &amp; Transitions - Forma</title>");
    expect(html).toContain('<link rel="canonical" href="https://forma-lang.com/playground/demo/metakit" />');
  });
});

function mockEnv(response = new Response(indexHtml, {
  headers: { "content-type": "text/html" },
})) {
  return {
    ASSETS: {
      fetch: vi.fn(async () => response.clone()),
    },
  };
}
