import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { checkModuleGraph, ModuleError } from "../src/Modules.js";
import {
  buildPreludeBundle,
  loadPreludeFromPackage,
  managePackages,
  readModuleGraph,
  readNodePackages,
  renderPreludeBundleModule,
  verifyPackages,
} from "../src/Node.js";
import {
  findFormaRoot,
  hashFormaManifest,
  hasFormaManifest,
  packageFiles,
  readFormaManifest,
  type FormaManifest,
} from "../src/node/package-files.js";
import type { FormaManifest as PreludeFormaManifest } from "../src/prelude-package.js";
import { sha256 } from "../src/source/sha256.js";

const temporary: string[] = [];
const temp = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forma-pkg-json-")));
  temporary.push(root);
  return root;
};
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

const write = (root: string, path: string, value: unknown) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
};

const failure = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof ModuleError) return error.diagnostic;
    throw error;
  }
  throw new Error("expected a ModuleError");
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function npmFormaRepo(name: string) {
  const root = temp(), bare = join(root, "remote.git"), work = join(root, "work");
  git(root, "init", "--bare", bare);
  mkdirSync(work);
  git(work, "init", "-b", "main");
  git(work, "config", "user.email", "test@example.invalid");
  git(work, "config", "user.name", "Package Test");
  git(work, "remote", "add", "origin", bare);
  const source = (ref: string) => `git+${pathToFileURL(bare).href}@${ref}`;
  const release = (ref: string, dependencies: Record<string, string> = {}) => {
    write(work, "package.json", {
      name,
      version: ref.replace(/^v/, ""),
      scripts: { test: "vitest" },
      forma: {
        exports: { ".": "./src/index.lisp" },
        ...(Object.keys(dependencies).length ? { dependencies } : {}),
        imports: { Queue: "effect/Queue", Effect: { from: "effect/Effect", named: true } },
      },
    });
    write(work, "src/index.lisp", "(export answer) (define answer 42)");
    write(work, "README.md", "not vendored");
    git(work, "add", ".");
    git(work, "commit", "--allow-empty", "-m", ref);
    if (ref !== "main") git(work, "tag", ref);
    git(work, "push", "origin", "main", "--tags");
    return git(work, "rev-parse", "HEAD");
  };
  return { source, release };
}

describe("package.json#forma manifests", () => {
  test("reads package.json#forma, inherits name and version, and preserves imports", () => {
    const root = temp();
    write(root, "package.json", {
      name: "@acme/queues",
      version: "1.2.3",
      scripts: { test: "vitest" },
      forma: {
        exports: { ".": "./src/index.lisp" },
        prelude: "./src/prelude.lisp",
        dependencies: { "@acme/core": "./core" },
        imports: {
          Queue: "effect/Queue",
          Effect: { from: "effect/Effect", named: true },
          Schema: { from: "effect/Schema", named: false },
          Layer: { from: "effect/Layer" },
        },
      },
    });

    const manifest = readFormaManifest(root);
    expect(manifest).toEqual({
      name: "@acme/queues",
      version: "1.2.3",
      exports: { ".": "./src/index.lisp" },
      prelude: "./src/prelude.lisp",
      dependencies: { "@acme/core": "./core" },
      imports: {
        Queue: "effect/Queue",
        Effect: { from: "effect/Effect", named: true },
        Schema: { from: "effect/Schema", named: false },
        Layer: { from: "effect/Layer" },
      },
    } satisfies FormaManifest);

    // Confirm PreludeFormaManifest accepts the same imports shape.
    const preludeManifest: PreludeFormaManifest = {
      name: "@acme/queues",
      version: "1.2.3",
      exports: manifest.exports,
      imports: manifest.imports,
    };
    expect(preludeManifest.imports?.Queue).toBe("effect/Queue");
  });

  test("allows matching name/version inside forma and rejects disagreements", () => {
    const root = temp();
    write(root, "package.json", {
      name: "@acme/pkg",
      version: "1.0.0",
      forma: { name: "@acme/pkg", version: "1.0.0", exports: { ".": "./index.lisp" } },
    });
    expect(readFormaManifest(root)).toEqual({
      name: "@acme/pkg",
      version: "1.0.0",
      exports: { ".": "./index.lisp" },
    });

    write(root, "package.json", {
      name: "@acme/pkg",
      version: "1.0.0",
      forma: { name: "@acme/other", exports: { ".": "./index.lisp" } },
    });
    expect(failure(() => readFormaManifest(root))).toMatchObject({
      code: "module/package-manifest",
      message: expect.stringContaining("forma.name"),
    });

    write(root, "package.json", {
      name: "@acme/pkg",
      version: "1.0.0",
      forma: { version: "2.0.0", exports: { ".": "./index.lisp" } },
    });
    expect(failure(() => readFormaManifest(root))).toMatchObject({
      code: "module/package-manifest",
      message: expect.stringContaining("forma.version"),
    });
  });

  test("rejects ambiguity when both forma.json and package.json#forma exist", () => {
    const root = temp();
    write(root, "forma.json", { name: "app", exports: {} });
    write(root, "package.json", { name: "app", version: "1.0.0", forma: { exports: {} } });

    expect(failure(() => readFormaManifest(root))).toMatchObject({
      code: "module/package-manifest",
      message: expect.stringMatching(/both forma\.json and package\.json/i),
    });
    expect(failure(() => hashFormaManifest(root))).toMatchObject({
      code: "module/package-manifest",
    });
  });

  test("standalone forma.json continues working alongside an unrelated package.json", () => {
    const root = temp();
    write(root, "forma.json", { name: "app", version: "0.1.0", exports: { ".": "./index.lisp" } });
    write(root, "package.json", { name: "npm-tooling", private: true, scripts: { build: "tsc" } });
    write(root, "index.lisp", "(export x) (define x 1)");

    expect(readFormaManifest(root)).toEqual({
      name: "app",
      version: "0.1.0",
      exports: { ".": "./index.lisp" },
    });
    expect(hashFormaManifest(root)).toBe(sha256(readFileSync(join(root, "forma.json"), "utf8")));
    expect(Object.keys(packageFiles(root))).toEqual(["forma.json", "index.lisp"]);
  });

  test("hasFormaManifest and findFormaRoot recognize both forma.json and package.json#forma", () => {
    const root = temp();
    const plain = join(root, "plain");
    const npmPkg = join(root, "npm-pkg");
    const nested = join(npmPkg, "src", "deep");
    const formaPkg = join(root, "forma-pkg");
    mkdirSync(plain, { recursive: true });
    mkdirSync(nested, { recursive: true });
    mkdirSync(formaPkg, { recursive: true });

    write(plain, "package.json", { name: "plain", version: "1.0.0" });
    write(npmPkg, "package.json", { name: "@acme/npm-pkg", version: "1.0.0", forma: { exports: {} } });
    write(formaPkg, "forma.json", { name: "forma-pkg", exports: {} });

    expect(hasFormaManifest(root)).toBe(false);
    expect(hasFormaManifest(plain)).toBe(false);
    expect(hasFormaManifest(npmPkg)).toBe(true);
    expect(hasFormaManifest(formaPkg)).toBe(true);

    expect(findFormaRoot(nested)).toBe(npmPkg);
    expect(findFormaRoot(plain)).toBeUndefined();
    expect(findFormaRoot(formaPkg)).toBe(formaPkg);

    // Non-object "forma" in package.json is not a valid manifest marker.
    const bad = join(root, "bad");
    write(bad, "package.json", { name: "bad", forma: null });
    expect(hasFormaManifest(bad)).toBe(false);
  });

  test("validates imports entries in both forma.json and package.json#forma", () => {
    const root = temp();
    const cases: unknown[] = [
      "not-an-object",
      ["effect/Queue"],
      { "": "effect/Queue" },
      { "bad name": "effect/Queue" },
      { "123": "effect/Queue" },
      { Queue: "" },
      { Queue: 42 },
      { Queue: {} },
      { Queue: { from: "" } },
      { Queue: { from: "effect/Queue", named: "yes" } },
      { Queue: { from: "effect/Queue", extra: true } },
    ];
    for (const badImports of cases) {
      write(root, "package.json", {
        name: "@acme/bad",
        version: "1.0.0",
        forma: { exports: {}, imports: badImports },
      });
      expect(failure(() => readFormaManifest(root)).code).toBe("module/package-manifest");
    }

    // Valid imports in standalone forma.json also work.
    rmSync(join(root, "package.json"));
    write(root, "forma.json", {
      name: "@acme/good",
      exports: {},
      imports: { Queue: "effect/Queue", Effect: { from: "effect/Effect", named: true } },
    });
    expect(readFormaManifest(root).imports).toEqual({
      Queue: "effect/Queue",
      Effect: { from: "effect/Effect", named: true },
    });
  });

  test.each(["exports", "prelude"])("retired .forma extension diagnostic works inside package.json#forma %s", (field) => {
    const root = temp();
    write(root, "package.json", {
      name: "app",
      version: "1.0.0",
      forma: {
        dependencies: { util: "./index.forma" },
        exports: field === "exports" ? { ".": "./index.forma" } : {},
        ...(field === "prelude" ? { prelude: "./index.forma" } : {}),
      },
    });
    const text = readFileSync(join(root, "package.json"), "utf8");
    const diagnostic = failure(() => readFormaManifest(root));
    expect(diagnostic).toMatchObject({ code: "module/retired-extension", help: expect.stringContaining(".lisp") });
    expect(diagnostic.fix).toEqual([{
      span: {
        sourceId: join(root, "package.json"),
        startOffset: text.lastIndexOf('"./index.forma"'),
        endOffset: text.lastIndexOf('"./index.forma"') + '"./index.forma"'.length,
      },
      newText: '"./index.lisp"',
    }]);
  });

  test("hashFormaManifest ignores unrelated package.json edits and reacts to forma/name/version edits", () => {
    const root = temp();
    write(root, "package.json", {
      name: "@acme/app",
      version: "1.0.0",
      scripts: { test: "vitest" },
      devDependencies: { typescript: "^5.0.0" },
      forma: {
        exports: { ".": "./src/main.lisp" },
        imports: { Queue: "effect/Queue", Effect: { from: "effect/Effect", named: true } },
      },
    });
    const initial = hashFormaManifest(root);

    // Reorder keys and change unrelated npm metadata: hash must stay identical.
    write(root, "package.json", {
      description: "Added description",
      devDependencies: { typescript: "^5.8.0", vitest: "^3.0.0" },
      forma: {
        imports: { Effect: { named: true, from: "effect/Effect" }, Queue: "effect/Queue" },
        exports: { ".": "./src/main.lisp" },
      },
      version: "1.0.0",
      name: "@acme/app",
      scripts: { test: "vitest --run", build: "tsup" },
    });
    expect(hashFormaManifest(root)).toBe(initial);

    // Changing version, name, or any forma field invalidates the hash.
    write(root, "package.json", {
      name: "@acme/app",
      version: "1.0.1",
      forma: {
        exports: { ".": "./src/main.lisp" },
        imports: { Queue: "effect/Queue", Effect: { from: "effect/Effect", named: true } },
      },
    });
    expect(hashFormaManifest(root)).not.toBe(initial);
  });

  test("package-manager add, update, vendor, and module graph work end-to-end with package.json#forma", async () => {
    const util = npmFormaRepo("@acme/util");
    const commit = util.release("v1.0.0");

    const root = temp();
    write(root, "package.json", {
      name: "@acme/app",
      version: "0.1.0",
      scripts: { test: "vitest" },
      devDependencies: { vitest: "^3.0.0" },
      forma: {
        exports: {},
      },
    });
    write(root, "src/main.lisp", '(import "@acme/util" [answer]) (export result) (define result answer)');

    const lock = await managePackages({ command: "add", name: "@acme/util", source: util.source("v1.0.0") }, root);
    expect(lock.manifest).toBe(hashFormaManifest(root));
    expect(lock.packages["@acme/util"]).toMatchObject({
      source: util.source("v1.0.0"),
      resolved: "v1.0.0",
      commit,
    });
    expect(Object.keys(lock.packages["@acme/util"]!.files)).toEqual(["package.json", "src/index.lisp"]);
    expect(readdirSync(join(root, "vendor/@acme/util"))).toEqual(["package.json", "src"]);

    // Verify package.json kept npm fields while updating forma.dependencies.
    const updatedPkgJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(updatedPkgJson.scripts).toEqual({ test: "vitest" });
    expect(updatedPkgJson.devDependencies).toEqual({ vitest: "^3.0.0" });
    expect(updatedPkgJson.forma.dependencies).toEqual({ "@acme/util": util.source("v1.0.0") });

    // Module graph resolves and typechecks through package.json#forma root & vendored dep.
    const nodePackages = readNodePackages(join(root, "src/main.lisp"));
    expect(nodePackages?.table.packages.map(p => p.name)).toEqual(["@acme/util"]);
    expect(checkModuleGraph(readModuleGraph(join(root, "src/main.lisp"))).diagnostics).toEqual([]);

    // Unrelated edits to root package.json scripts/devDependencies do NOT invalidate forma.lock.
    write(root, "package.json", {
      ...updatedPkgJson,
      scripts: { test: "vitest --run", lint: "eslint ." },
      devDependencies: { vitest: "^3.1.0" },
    });
    expect(verifyPackages(root).table.packages.map(p => p.name)).toEqual(["@acme/util"]);

    // forma vendor works after wiping vendor/ even with unrelated npm edits in package.json.
    rmSync(join(root, "vendor"), { recursive: true });
    await managePackages({ command: "vendor" }, root);
    expect(verifyPackages(root).table.packages.map(p => p.name)).toEqual(["@acme/util"]);
  }, 30_000);

  test("supports multi-file prelude[], diagnostics, and preludeBundle in package.json#forma", () => {
    const root = temp();
    write(root, "package.json", {
      name: "@acme/multi-prelude",
      version: "0.2.0",
      forma: {
        exports: {},
        prelude: ["./src/base.lisp", "./src/forms.lisp"],
        diagnostics: "./diagnostics.json",
        preludeBundle: "./dist/prelude-bundle.json",
      },
    });

    const manifest = readFormaManifest(root);
    expect(manifest).toEqual({
      name: "@acme/multi-prelude",
      version: "0.2.0",
      exports: {},
      prelude: ["./src/base.lisp", "./src/forms.lisp"],
      diagnostics: "./diagnostics.json",
      preludeBundle: "./dist/prelude-bundle.json",
    } satisfies FormaManifest);

    // Rejects invalid prelude[], diagnostics, and preludeBundle shapes
    const invalidCases: Record<string, unknown>[] = [
      { exports: {}, prelude: [] },
      { exports: {}, prelude: ["./src/ok.lisp", 42] },
      { exports: {}, prelude: ["../escape.lisp"] },
      { exports: {}, prelude: ["./src/not-lisp.txt"] },
      { exports: {}, diagnostics: "./diagnostics.txt" },
      { exports: {}, diagnostics: "../outside.json" },
      { exports: {}, preludeBundle: "../outside.json" },
      { exports: {}, preludeBundle: "./dist/bundle.bin" },
    ];
    for (const badForma of invalidCases) {
      write(root, "package.json", { name: "@acme/bad", version: "1.0.0", forma: badForma });
      expect(failure(() => readFormaManifest(root)).code).toBe("module/package-manifest");
    }

    // Retired .forma extension diagnostic works inside multi-file prelude[]
    write(root, "package.json", {
      name: "@acme/retired-array",
      version: "1.0.0",
      forma: {
        exports: {},
        prelude: ["./src/base.lisp", "./src/old.forma"],
      },
    });
    const diag = failure(() => readFormaManifest(root));
    expect(diag).toMatchObject({ code: "module/retired-extension", help: expect.stringContaining(".lisp") });
  });

  test("loadPreludeFromPackage hits fresh preludeBundle and falls back when stale or absent", () => {
    const root = temp();
    const preludeA = '(type AlphaIR {:kind "Alpha" :name Symbol})\n(define alpha-id [x] x)\n';
    const preludeB = [
      '(form (alpha name)',
      '  :types {:name (Declares Alpha)}',
      '  :type (fn [holes] (quote Int))',
      '  :ir AlphaIR {:kind "Alpha" :name name})',
      "",
    ].join("\n");
    const diagnosticsJson = [
      {
        code: "alpha/notice",
        summary: "Alpha notice",
        stability: "unstable",
      },
    ];

    write(root, "package.json", {
      name: "@acme/alpha",
      version: "1.0.0",
      forma: {
        exports: {},
        prelude: ["./src/a.lisp", "./src/b.lisp"],
        diagnostics: "./diagnostics.json",
        preludeBundle: "./dist/prelude-bundle.json",
      },
    });
    write(root, "src/a.lisp", preludeA);
    write(root, "src/b.lisp", preludeB);
    write(root, "diagnostics.json", diagnosticsJson);
    write(root, "src/index.ts", "// entry\n");

    // 1. When preludeBundle is absent on disk, falls back to live preludes + diagnostics
    const absentResult = loadPreludeFromPackage(pathToFileURL(join(root, "src/index.ts")).href);
    expect("preludeBundle" in absentResult).toBe(false);
    if (!("preludeBundle" in absentResult)) {
      expect(absentResult.preludes).toEqual([
        { id: "src/a.lisp", source: preludeA },
        { id: "src/b.lisp", source: preludeB },
      ]);
      expect(absentResult.diagnostics).toMatchObject({
        "alpha/notice": { code: "alpha/notice", summary: "Alpha notice" },
      });
    }

    // 2. Build & write compressed bundle -> loadPreludeFromPackage returns fresh { preludeBundle }
    const built = buildPreludeBundle({ rootDir: root, compressSnapshot: true });
    expect(built.snapshotKey).toMatch(/^snapshot:v1:[0-9a-f]{64}$/);
    expect(built.snapshotKey).not.toContain("AlphaIR");
    expect(built.snapshot).toBeUndefined();
    expect(built.snapshotGzip).toBeDefined();
    write(root, "dist/prelude-bundle.json", renderPreludeBundleModule(built, "json", { compact: true }));

    // Accepts file:// string, URL instance, and directory path
    for (const input of [
      pathToFileURL(join(root, "src/index.ts")).href,
      pathToFileURL(join(root, "src/index.ts")),
      root,
    ]) {
      const freshResult = loadPreludeFromPackage(input);
      expect("preludeBundle" in freshResult).toBe(true);
      if ("preludeBundle" in freshResult) {
        expect(freshResult.preludeBundle.digest).toBe(built.digest);
        expect(freshResult.preludeBundle.snapshotKey).toBe(built.snapshotKey);
      }
    }

    // 3. Edit a prelude source -> bundle is now stale, falls back to live sources
    const updatedPreludeA = preludeA + "(define alpha-extra [y] y)\n";
    write(root, "src/a.lisp", updatedPreludeA);
    const staleResult = loadPreludeFromPackage(root);
    expect("preludeBundle" in staleResult).toBe(false);
    if (!("preludeBundle" in staleResult)) {
      expect(staleResult.preludes[0]?.source).toBe(updatedPreludeA);
      expect(staleResult.preludes[1]?.source).toBe(preludeB);
    }
  });
});
