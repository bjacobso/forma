import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { findMcpProjectRoot, hasPackageJsonForma } from "../src/cli/mcp.js";

const cli = resolve(import.meta.dirname, "../dist/cli.mjs");

describe("MCP project root discovery for package.json#forma", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "forma-mcp-roots-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "forma-mcp-roots-outside-")));

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test("recognizes package.json#forma alongside forma.json and ignores non-object forma fields", () => {
    const pkgProject = join(dir, "pkg-project");
    const nested = join(pkgProject, "packages", "sub", "src");
    mkdirSync(nested, { recursive: true });

    writeFileSync(
      join(pkgProject, "package.json"),
      JSON.stringify({ name: "pkg-app", version: "1.0.0", forma: { exports: { ".": "./src/main.lisp" } } }),
    );
    writeFileSync(join(pkgProject, "packages", "package.json"), JSON.stringify({ name: "plain" }));
    writeFileSync(join(pkgProject, "packages", "sub", "package.json"), JSON.stringify({ name: "bad", forma: null }));

    const filePath = join(nested, "main.lisp");
    writeFileSync(filePath, "1");

    expect(hasPackageJsonForma(pkgProject)).toBe(true);
    expect(hasPackageJsonForma(join(pkgProject, "packages"))).toBe(false);
    expect(hasPackageJsonForma(join(pkgProject, "packages", "sub"))).toBe(false);
    expect(findMcpProjectRoot(filePath, dir)).toBe(pkgProject);

    // Array and primitive forma values are not Forma project roots.
    for (const bad of [[], "str", 123, false]) {
      writeFileSync(join(pkgProject, "packages", "sub", "package.json"), JSON.stringify({ name: "bad", forma: bad }));
      expect(hasPackageJsonForma(join(pkgProject, "packages", "sub"))).toBe(false);
      expect(findMcpProjectRoot(filePath, dir)).toBe(pkgProject);
    }

    // Stops at root and does not walk above it.
    const noProject = join(dir, "no-project", "main.lisp");
    mkdirSync(join(dir, "no-project"), { recursive: true });
    writeFileSync(noProject, "1");
    expect(findMcpProjectRoot(noProject, join(dir, "no-project"))).toBeUndefined();
  });

  test("enforces confinement callback on package.json symlinks", () => {
    const escaped = join(dir, "escaped-pkg");
    mkdirSync(escaped, { recursive: true });
    writeFileSync(join(outside, "package.json"), JSON.stringify({ name: "outside", forma: {} }));
    symlinkSync(join(outside, "package.json"), join(escaped, "package.json"));
    const main = join(escaped, "main.lisp");
    writeFileSync(main, "1");

    expect(() =>
      findMcpProjectRoot(main, dir, (candidate) => {
        const real = realpathSync(candidate);
        if (!real.startsWith(dir)) throw new Error("Path leaves the MCP server working directory.");
        return real;
      }),
    ).toThrow("Path leaves the MCP server working directory.");
  });
});

describe("MCP server with package.json#forma projects", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "forma-mcp-pkg-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "forma-mcp-pkg-outside-")));
  const client = new Client({ name: "forma-mcp-roots-test", version: "1.0.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], cwd: dir, stderr: "pipe" });

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return result.structuredContent as Record<string, any>;
  };

  beforeAll(async () => {
    await client.connect(transport);
  }, 30_000);

  afterAll(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test("checks a package.json#forma project, confines deps/vendor, and rejects dual manifests", async () => {
    const appDir = join(dir, "app");
    mkdirSync(join(appDir, "src"), { recursive: true });
    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify({ name: "app", version: "1.0.0", forma: { exports: { ".": "./src/main.lisp" } } }),
    );
    writeFileSync(join(appDir, "src", "main.lisp"), "(+ 1 2)");

    expect(await call("check", { path: "app/src/main.lisp" })).toMatchObject({
      ok: true,
      type: "Int",
      diagnostics: [],
    });

    // Rejects local dependency escaping cwd via package.json#forma
    const escapeDepDir = join(dir, "escape-dep");
    mkdirSync(escapeDepDir, { recursive: true });
    writeFileSync(
      join(escapeDepDir, "package.json"),
      JSON.stringify({
        name: "escape-dep",
        forma: { dependencies: { outside: relative(escapeDepDir, outside) } },
      }),
    );
    writeFileSync(join(escapeDepDir, "main.lisp"), "1");
    expect(await call("check", { path: "escape-dep/main.lisp" })).toMatchObject({ ok: false });

    // Rejects symlinked vendor escaping cwd in a package.json#forma project
    const vendorEscapeDir = join(dir, "vendor-escape");
    mkdirSync(vendorEscapeDir, { recursive: true });
    writeFileSync(join(vendorEscapeDir, "package.json"), JSON.stringify({ name: "vendor-escape", forma: {} }));
    writeFileSync(join(vendorEscapeDir, "main.lisp"), "1");
    symlinkSync(outside, join(vendorEscapeDir, "vendor"));
    expect(await call("check", { path: "vendor-escape/main.lisp" })).toMatchObject({ ok: false });

    // Rejects dual manifests (both forma.json and package.json#forma)
    const dualDir = join(dir, "dual");
    mkdirSync(dualDir, { recursive: true });
    writeFileSync(join(dualDir, "forma.json"), JSON.stringify({ name: "dual", exports: {} }));
    writeFileSync(join(dualDir, "package.json"), JSON.stringify({ name: "dual", forma: { exports: {} } }));
    writeFileSync(join(dualDir, "main.lisp"), "1");
    expect(await call("check", { path: "dual/main.lisp" })).toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "module/package-manifest" })],
    });
  }, 30_000);
});
