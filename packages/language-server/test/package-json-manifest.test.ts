import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { hasFormaManifest } from "@forma-language/core/node";
import { afterEach, describe, expect, test } from "vitest";
import { TextDocument } from "vscode-languageserver-textdocument";

import { FormaWorkspace, getDefinition, getDiagnostics } from "../src/index.js";
import {
  findFormaProjectRoot,
  loadProjectContext,
  projectStamp,
} from "../src/modules.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "forma-ls-pkg-json-")));
  tempDirs.push(dir);
  return dir;
}

const position = (document: TextDocument, text: string, delta = 0, nth = 0) => {
  let offset = -1;
  for (let count = 0; count <= nth; count++) offset = document.getText().indexOf(text, offset + 1);
  if (offset < 0) throw new Error(`no ${text}`);
  return document.positionAt(offset + delta);
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("package.json#forma project root discovery, prelude loading, and invalidation", () => {
  test("discovers package.json#forma walking upward and ignores non-object forma fields", async () => {
    const root = await makeTempDir();
    const nested = join(root, "packages", "sub", "src");
    await mkdir(nested, { recursive: true });

    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ name: "my-app", version: "1.2.3", forma: { exports: { ".": "./src/main.lisp" } } }),
    );
    // Plain package.json without "forma" should be skipped.
    await writeFile(join(root, "packages", "package.json"), JSON.stringify({ name: "plain-pkg" }));
    // Non-plain-object "forma" values should be skipped.
    for (const badValue of [null, true, "yes", 42, ["a"]]) {
      await writeFile(
        join(root, "packages", "sub", "package.json"),
        JSON.stringify({ name: "sub", forma: badValue }),
      );
      expect(hasFormaManifest(join(root, "packages", "sub"))).toBe(false);
      expect(findFormaProjectRoot(nested, root)).toBe(root);
    }

    // Invalid JSON in intermediate package.json is ignored gracefully.
    await writeFile(join(root, "packages", "sub", "package.json"), "{ not-json");
    expect(hasFormaManifest(join(root, "packages", "sub"))).toBe(false);
    expect(findFormaProjectRoot(nested, root)).toBe(root);
  });

  test("inherits name and version from top-level package.json and rejects dual manifests", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "inherited-app",
        version: "0.4.0",
        forma: { prelude: "./prelude.lisp" },
      }),
    );

    const ctx = loadProjectContext(dir);
    expect(ctx.manifest.name).toBe("inherited-app");
    expect(ctx.manifest.version).toBe("0.4.0");
    expect(ctx.manifest.exports).toEqual({});
    expect(ctx.preludePath).toBe(join(dir, "prelude.lisp"));
    expect(ctx.manifestPath).toBe(join(dir, "package.json"));

    // Adding forma.json alongside package.json#forma must error rather than silently pick one.
    await writeFile(
      join(dir, "forma.json"),
      JSON.stringify({ name: "other-app", exports: { ".": "./main.lisp" } }),
    );
    expect(() => loadProjectContext(dir)).toThrow(/both forma\.json and package\.json/i);
  });

  test("projectStamp includes package.json and changes when package.json is edited", async () => {
    const dir = await makeTempDir();
    const pkgPath = join(dir, "package.json");
    await writeFile(pkgPath, JSON.stringify({ name: "app", forma: {} }));
    const stamp1 = projectStamp(dir);
    expect(stamp1).toContain("package.json:");
    expect(stamp1).not.toContain("package.json:missing");

    await writeFile(pkgPath, JSON.stringify({ name: "app", version: "1.0.0", forma: { prelude: "./p.lisp" } }));
    const stamp2 = projectStamp(dir);
    expect(stamp2).not.toBe(stamp1);
  });

  test("loads project prelude from package.json#forma and invalidates on disk and memory edits", async () => {
    const dir = await makeTempDir();
    const srcDir = join(dir, "src");
    await mkdir(srcDir, { recursive: true });

    const preludeAPath = join(dir, "prelude-a.lisp");
    const preludeBPath = join(dir, "prelude-b.lisp");
    const mainPath = join(srcDir, "main.lisp");
    const pkgPath = join(dir, "package.json");

    await writeFile(preludeAPath, "(export base)\n(define base 10)\n");
    await writeFile(preludeBPath, '(export base)\n(define base "not-an-int")\n');
    const mainSource = "(define total (+ base 5))\n";
    await writeFile(mainPath, mainSource);
    await writeFile(
      pkgPath,
      JSON.stringify({ name: "pkg-app", version: "1.0.0", forma: { prelude: "./prelude-a.lisp" } }, null, 2),
    );

    const workspace = new FormaWorkspace({ workspaceRoot: dir, preludePaths: [] });
    const preludeAUri = pathToFileURL(preludeAPath).href;
    const mainUri = pathToFileURL(mainPath).href;
    const mainDoc = TextDocument.create(mainUri, "forma", 1, mainSource);
    await workspace.update(mainDoc);

    // Clean diagnostics using prelude-a.lisp from package.json#forma
    expect(getDiagnostics(workspace, mainDoc).diagnostics).toEqual([]);

    // Go-to-definition resolves into prelude-a.lisp
    const def = getDefinition(workspace, mainDoc, {
      textDocument: { uri: mainUri },
      position: position(mainDoc, "base", 1),
    });
    expect(def?.uri).toBe(preludeAUri);

    // Editing package.json on disk to point to prelude-b.lisp invalidates the cached project & analysis
    await writeFile(
      pkgPath,
      JSON.stringify(
        { name: "pkg-app", version: "1.0.1", forma: { prelude: "./prelude-b.lisp", exports: { ".": "./src/main.lisp" } } },
        null,
        2,
      ),
    );
    expect(getDiagnostics(workspace, mainDoc).diagnostics.map((d) => d.code)).toContain(
      "typecheck/type-mismatch",
    );

    // Adding forma.json alongside package.json#forma surfaces a manifest error
    const formaJsonPath = join(dir, "forma.json");
    await writeFile(formaJsonPath, JSON.stringify({ name: "pkg-app", exports: {} }));
    const dualDiags = getDiagnostics(workspace, mainDoc).diagnostics;
    expect(dualDiags.map((d) => d.code)).toContain("module/package-manifest");

    // Removing forma.json and restoring prelude-a.lisp invalidates and recovers cleanly
    await unlink(formaJsonPath);
    await writeFile(
      pkgPath,
      JSON.stringify({ name: "pkg-app", version: "1.0.2", forma: { prelude: "./prelude-a.lisp" } }, null, 2),
    );
    expect(getDiagnostics(workspace, mainDoc).diagnostics).toEqual([]);
  });
});
