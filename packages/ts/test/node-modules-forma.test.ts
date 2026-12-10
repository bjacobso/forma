import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { elaborateProgram } from "../src/descriptor/elaborate.js";
import { emitFormTypeScript } from "../src/descriptor/form-emitter.js";
import { checkModuleGraph, ModuleError } from "../src/Modules.js";
import {
  collectDeclarativeImports,
  discoverNodeModulesPackages,
  readModuleGraph,
  readNodePackages,
  resolveNodeModulesFormaPackage,
} from "../src/Node.js";
import { packageFiles } from "../src/node/package-files.js";
import { preludeSource } from "../src/Preludes.js";
import { sha256 } from "../src/source/sha256.js";

const temporary: string[] = [];
const temp = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "forma-nm-")));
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

describe("node_modules Forma package discovery", () => {
  test("resolves unscoped and scoped @scope/pkg packages walking upward through node_modules/", () => {
    const workspace = temp();
    write(workspace, "node_modules/forma-math/package.json", {
      name: "forma-math",
      version: "1.0.0",
      forma: {
        exports: { ".": "./src/index.lisp" },
      },
    });
    write(workspace, "node_modules/forma-math/src/index.lisp", "(export double) (define (double x) (* 2 x))");

    write(workspace, "node_modules/@acme/queues/package.json", {
      name: "@acme/queues",
      version: "2.0.0",
      dependencies: { "forma-math": "^1.0.0", effect: "4.1.1" },
      forma: {
        prelude: "./src/prelude.lisp",
        exports: { ".": "./src/prelude.lisp" },
        imports: {
          Queue: "effect/Queue",
          Effect: { from: "effect", named: true },
        },
      },
    });
    write(
      workspace,
      "node_modules/@acme/queues/src/prelude.lisp",
      '(import "forma-math" [double]) (export cap) (define cap (double 8))',
    );
    // Non-Forma npm package should be ignored.
    write(workspace, "node_modules/effect/package.json", {
      name: "effect",
      version: "4.1.1",
      exports: { ".": "./dist/index.js" },
    });

    const app = join(workspace, "apps", "web");
    write(app, "package.json", {
      name: "@acme/web",
      version: "0.1.0",
      dependencies: { "@acme/queues": "^2.0.0", effect: "4.1.1" },
      devDependencies: { "forma-math": "^1.0.0" },
      forma: { exports: {} },
    });
    write(
      app,
      "src/main.lisp",
      '(import "@acme/queues" [cap]) (import "forma-math" [double]) (export total) (define total (double cap))',
    );

    const resolved = resolveNodeModulesFormaPackage("@acme/queues", join(app, "src"));
    expect(resolved?.name).toBe("@acme/queues");
    expect(resolved?.directory).toBe(join(workspace, "node_modules/@acme/queues"));
    expect(resolved?.manifest.imports).toEqual({
      Queue: "effect/Queue",
      Effect: { from: "effect", named: true },
    });
    expect(resolveNodeModulesFormaPackage("effect", app)).toBeUndefined();

    const packages = readNodePackages(join(app, "src/main.lisp"))!;
    expect(packages.table.packages.map((p) => p.name)).toEqual(["@acme/queues", "forma-math"]);
    expect(packages.table.dependencies).toEqual(["@acme/queues", "forma-math"]);
    expect(packages.imports).toEqual({
      Effect: { from: "effect", named: true },
      Queue: "effect/Queue",
    });

    const graph = readModuleGraph(join(app, "src/main.lisp"));
    expect(checkModuleGraph(graph).diagnostics).toEqual([]);
    expect(graph.modules.map((m) => m.id)).toEqual([
      "pkg:forma-math/src/index.lisp",
      "pkg:@acme/queues/src/prelude.lisp",
      join(app, "src/main.lisp"),
    ]);
  });

  test("follows pnpm-style store and workspace symlinks via realpathSync", () => {
    const root = temp();
    // Simulate pnpm virtual store:
    // node_modules/.pnpm/@acme+core@1.0.0/node_modules/@acme/core
    // node_modules/.pnpm/@acme+queues@1.0.0/node_modules/@acme/queues -> depends on sibling @acme/core symlink
    const coreStore = join(root, "node_modules/.pnpm/@acme+core@1.0.0/node_modules/@acme/core");
    write(coreStore, "package.json", {
      name: "@acme/core",
      version: "1.0.0",
      forma: {
        exports: { ".": "./src/index.lisp" },
        imports: { Schema: { from: "effect", named: true } },
      },
    });
    write(coreStore, "src/index.lisp", "(export base) (define base 10)");

    const queuesStore = join(root, "node_modules/.pnpm/@acme+queues@1.0.0/node_modules/@acme/queues");
    write(queuesStore, "package.json", {
      name: "@acme/queues",
      version: "1.0.0",
      dependencies: { "@acme/core": "1.0.0" },
      forma: {
        exports: { ".": "./src/index.lisp" },
        imports: { Queue: "effect/Queue" },
      },
    });
    write(
      queuesStore,
      "src/index.lisp",
      '(import "@acme/core" [base]) (export size) (define size (+ base 6))',
    );
    // Sibling symlink inside pnpm's per-package node_modules.
    mkdirSync(join(root, "node_modules/.pnpm/@acme+queues@1.0.0/node_modules/@acme"), { recursive: true });
    symlinkSync(
      coreStore,
      join(root, "node_modules/.pnpm/@acme+queues@1.0.0/node_modules/@acme/core"),
      "dir",
    );

    // Top-level app/node_modules/@acme/queues symlink into .pnpm store.
    const app = join(root, "app");
    write(app, "package.json", {
      name: "app",
      version: "0.1.0",
      optionalDependencies: { "@acme/queues": "1.0.0" },
      forma: { exports: {} },
    });
    mkdirSync(join(app, "node_modules/@acme"), { recursive: true });
    symlinkSync(queuesStore, join(app, "node_modules/@acme/queues"), "dir");
    write(app, "main.lisp", '(import "@acme/queues" [size]) (export answer) (define answer size)');

    const packages = readNodePackages(join(app, "main.lisp"))!;
    expect(packages.directories.get("@acme/queues")).toBe(realpathSync(queuesStore));
    expect(packages.directories.get("@acme/core")).toBe(realpathSync(coreStore));
    expect(packages.imports).toEqual({
      Queue: "effect/Queue",
      Schema: { from: "effect", named: true },
    });

    const graph = readModuleGraph(join(app, "main.lisp"));
    expect(checkModuleGraph(graph).diagnostics).toEqual([]);
  });

  test("vendor/ + forma.lock takes precedence over node_modules/ for the same package", () => {
    const root = temp();
    write(root, "package.json", {
      name: "app",
      version: "1.0.0",
      dependencies: { "@acme/util": "^2.0.0", "@acme/extra": "^1.0.0" },
      forma: {
        exports: {},
        dependencies: { "@acme/util": "github.com/acme/util@v1.0.0" },
        imports: { RootOnly: "effect/Data" },
      },
    });
    // Vendored @acme/util v1.0.0
    write(root, "vendor/@acme/util/forma.json", {
      name: "@acme/util",
      version: "1.0.0",
      exports: { ".": "./index.lisp" },
      imports: { Shared: "effect/VendorShared" },
    });
    write(root, "vendor/@acme/util/index.lisp", '(export source-name) (define source-name "vendored")');

    // node_modules/@acme/util v2.0.0 (must lose to vendor/)
    write(root, "node_modules/@acme/util/package.json", {
      name: "@acme/util",
      version: "2.0.0",
      forma: {
        exports: { ".": "./index.lisp" },
        imports: { Shared: "effect/NodeModulesShared" },
      },
    });
    write(root, "node_modules/@acme/util/index.lisp", '(export source-name) (define source-name "node-modules")');

    // node_modules/@acme/extra v1.0.0 (not vendored, so resolved from node_modules/)
    write(root, "node_modules/@acme/extra/package.json", {
      name: "@acme/extra",
      version: "1.0.0",
      forma: {
        exports: { ".": "./index.lisp" },
        imports: { Shared: "effect/ExtraShared", Queue: "effect/Queue" },
      },
    });
    write(root, "node_modules/@acme/extra/index.lisp", "(export bonus) (define bonus 7)");

    // Write valid forma.lock for the vendored dependency.
    write(root, "forma.lock", {
      version: 1,
      manifest: sha256(
        JSON.stringify({
          dependencies: { "@acme/util": "github.com/acme/util@v1.0.0" },
          exports: {},
          imports: { RootOnly: "effect/Data" },
          name: "app",
          version: "1.0.0",
        }),
      ),
      packages: {
        "@acme/util": {
          source: "github.com/acme/util@v1.0.0",
          resolved: "v1.0.0",
          commit: "b".repeat(40),
          files: packageFiles(join(root, "vendor/@acme/util")),
        },
      },
    });
    write(
      root,
      "main.lisp",
      '(import "@acme/util" [source-name]) (import "@acme/extra" [bonus]) (export out) (define out source-name)',
    );

    const packages = readNodePackages(join(root, "main.lisp"))!;
    expect(packages.directories.get("@acme/util")).toBe(join(root, "vendor/@acme/util"));
    expect(packages.directories.get("@acme/extra")).toBe(join(root, "node_modules/@acme/extra"));
    expect(packages.table.packages.find((p) => p.name === "@acme/util")?.version).toBe("1.0.0");
    // Precedence: root > vendored > node_modules.
    expect(packages.imports).toEqual({
      Queue: "effect/Queue",
      RootOnly: "effect/Data",
      Shared: "effect/VendorShared",
    });

    const graph = readModuleGraph(join(root, "main.lisp"));
    expect(checkModuleGraph(graph).diagnostics).toEqual([]);
    const utilModule = graph.modules.find((m) => m.id === "pkg:@acme/util/index.lisp");
    expect(utilModule?.source).toContain('"vendored"');

    // Vendor symlink integrity remains strictly enforced even when node_modules/ symlinks are allowed.
    const vendoredFile = join(root, "vendor/@acme/util/index.lisp");
    rmSync(vendoredFile);
    symlinkSync(join(root, "node_modules/@acme/util/index.lisp"), vendoredFile);
    expect(failure(() => readNodePackages(join(root, "main.lisp"))).code).toBe("module/package-integrity");
  });

  test("ignores non-Forma npm packages and resolves unmatched specifiers in plain package.json projects", () => {
    const root = temp();
    write(root, "node_modules/plain-lib/package.json", {
      name: "plain-lib",
      version: "1.0.0",
      main: "./index.js",
    });
    write(root, "node_modules/null-forma/package.json", {
      name: "null-forma",
      version: "1.0.0",
      forma: null,
    });
    write(root, "node_modules/@acme/unlisted/package.json", {
      name: "@acme/unlisted",
      version: "0.2.0",
      forma: {
        exports: { ".": "./src/index.lisp" },
        imports: { Queue: "effect/Queue" },
      },
    });
    write(root, "node_modules/@acme/unlisted/src/index.lisp", "(export greeting) (define greeting \"hi\")");

    // Plain package.json (no "forma" key) with non-Forma deps only.
    write(root, "package.json", {
      name: "consumer",
      version: "1.0.0",
      dependencies: { "plain-lib": "^1.0.0", "null-forma": "^1.0.0" },
    });
    write(root, "plain.lisp", "(export x) (define x 1)");
    expect(readNodePackages(join(root, "plain.lisp"))).toBeUndefined();

    // File importing an unmatched bare specifier that exists as a Forma package in node_modules/.
    write(root, "uses-unlisted.lisp", '(import "@acme/unlisted" [greeting]) (export msg) (define msg greeting)');
    const discovered = readNodePackages(join(root, "uses-unlisted.lisp"))!;
    expect(discovered.table.packages.map((p) => p.name)).toEqual(["@acme/unlisted"]);
    expect(discovered.imports).toEqual({ Queue: "effect/Queue" });
    expect(checkModuleGraph(readModuleGraph(join(root, "uses-unlisted.lisp"))).diagnostics).toEqual([]);
  });

  test("collects declarative imports and passes them directly to emitFormTypeScript", () => {
    const root = temp();
    const pkgDir = join(root, "node_modules/@acme/queue-dsl");
    write(pkgDir, "package.json", {
      name: "@acme/queue-dsl",
      version: "0.1.0",
      forma: {
        prelude: "./src/prelude.lisp",
        exports: { ".": "./src/prelude.lisp" },
        imports: {
          Queue: "effect/Queue",
          Effect: { from: "effect", named: true },
          Unused: "effect/Stream",
        },
      },
    });
    write(
      pkgDir,
      "src/prelude.lisp",
      `
(type BoundedQueueIR {:kind "BoundedQueue" :name String :capacity Int})
(form (bounded-queue name capacity)
  :types {:name String :capacity Int}
  :ir BoundedQueueIR
  :emit (fn [ir] \`(Queue.bounded ~(get ir :capacity)))
  {:kind "BoundedQueue" :name name :capacity capacity})
`,
    );
    write(root, "package.json", {
      name: "app",
      version: "0.1.0",
      dependencies: { "@acme/queue-dsl": "0.1.0" },
    });

    const packages = discoverNodeModulesPackages(root);
    const preludeDir = packages.directories.get("@acme/queue-dsl")!;
    const prelude = bootstrapFromSources(
      preludeSource("compiler.lisp"),
      readFileSync(join(preludeDir, "src/prelude.lisp"), "utf8"),
    );
    const elaborated = elaborateProgram('(bounded-queue "jobs" 32)', { prelude });
    expect(elaborated.diagnostics).toEqual([]);

    const decl = elaborated.declarations[0]!;
    const descriptor = prelude.descriptions.get(decl.formName)!;
    const emitted = emitFormTypeScript(descriptor, decl.payload, prelude.descriptions.list(), {
      imports: packages.imports,
    });
    expect(emitted).toBe(['import * as Queue from "effect/Queue";', "", "Queue.bounded(32)"].join("\n"));

    expect(
      collectDeclarativeImports([
        { Queue: "effect/Queue", Effect: "effect/Effect" },
        { Effect: { from: "effect", named: true } },
      ]),
    ).toEqual({
      Effect: { from: "effect", named: true },
      Queue: "effect/Queue",
    });
  });
});
