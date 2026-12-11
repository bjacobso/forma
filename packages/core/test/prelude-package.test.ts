import { Context, Effect, Layer } from "effect";
import { describe, expect, test } from "vitest";
import {
  composePreludePackages,
  type FormaManifest,
  type FormaPreludePackage,
} from "../src/PreludePackage.js";
import {
  composePreludePackages as composeFromPreludes,
  preludeSources,
} from "../src/Preludes.js";
import {
  checkModuleGraph,
  resolveModuleGraph,
  sourceModuleResolver,
} from "../src/Modules.js";

// =============================================================================
// Test fixtures
// =============================================================================

class AlphaService extends Context.Service<
  AlphaService,
  { readonly tag: () => string }
>()("AlphaService") {}

class BetaService extends Context.Service<
  BetaService,
  { readonly multiply: (n: number) => number }
>()("BetaService") {}

const alphaLisp = `
(export AlphaIR alpha-item)
(type AlphaIR {:kind "Alpha" :label String})
(form (alpha-item label)
  :types {:label String}
  :ir AlphaIR
  {:kind "Alpha" :label label})
`;

const betaLisp = `
(export BetaIR beta-item)
(type BetaIR {:kind "Beta" :title String :alpha AlphaIR})
(form (beta-item title alpha)
  :types {:title String :alpha AlphaIR}
  :ir BetaIR
  {:kind "Beta" :title title :alpha alpha})
`;

const gammaLisp = `
(export GammaIR gamma-item)
(type GammaIR {:kind "Gamma" :code Int})
(form (gamma-item code)
  :types {:code Int}
  :ir GammaIR
  {:kind "Gamma" :code code})
`;

function makeManifest(
  name: string,
  exports: Record<string, string>,
  extra?: Partial<Pick<FormaManifest, "version" | "prelude" | "dependencies">>,
): FormaManifest {
  return {
    name,
    version: extra?.version ?? "0.1.0",
    exports,
    ...(extra?.prelude !== undefined ? { prelude: extra.prelude } : {}),
    ...(extra?.dependencies !== undefined ? { dependencies: extra.dependencies } : {}),
  };
}

const alphaPkg: FormaPreludePackage<AlphaService, { readonly target: "alpha"; readonly source: string }> = {
  name: "@test/prelude-alpha",
  slug: "alpha",
  version: "0.1.0",
  description: "Base alpha prelude package",
  formaManifest: makeManifest("@test/prelude-alpha", { ".": "./src/alpha.lisp" }, { prelude: "./src/alpha.lisp" }),
  sources: { "src/alpha.lisp": alphaLisp },
  bootstrapOrder: ["src/alpha.lisp"],
  layer: Layer.succeed(AlphaService, { tag: () => "alpha-ok" }),
  generate: (source) => ({ target: "alpha", source }),
};

const betaPkg: FormaPreludePackage<BetaService, string> = {
  name: "@test/prelude-beta",
  slug: "beta",
  version: "0.2.0",
  description: "Extension beta prelude package depending on alpha",
  formaManifest: makeManifest(
    "@test/prelude-beta",
    { ".": "./src/beta.lisp" },
    {
      version: "0.2.0",
      dependencies: { "@test/prelude-alpha": "../alpha" },
    },
  ),
  sources: { "src/beta.lisp": betaLisp },
  bootstrapOrder: ["src/beta.lisp"],
  dependsOn: ["@test/prelude-alpha"],
  layer: Layer.succeed(BetaService, { multiply: (n) => n * 3 }),
  generate: (source, options) => `beta:${String(options?.["mode"] ?? "default")}:${source}`,
};

const gammaPkg: FormaPreludePackage = {
  name: "@test/prelude-gamma",
  slug: "gamma",
  version: "0.1.0",
  description: "Independent gamma prelude package without layer or generator",
  formaManifest: makeManifest("@test/prelude-gamma", { ".": "./src/prelude.lisp" }),
  sources: { "gamma.lisp": gammaLisp },
  bootstrapOrder: ["gamma.lisp"],
};

// =============================================================================
// Tests
// =============================================================================

describe("composePreludePackages", () => {
  test("re-exports composePreludePackages from Preludes entry point", () => {
    expect(composeFromPreludes).toBe(composePreludePackages);
  });

  test("composes a single prelude package with bootstrap, layer, generator, and packageTable", () => {
    const stack = composePreludePackages([alphaPkg]);

    expect(stack.packages.map((p) => p.name)).toEqual(["@test/prelude-alpha"]);
    expect(stack.packagesBySlug["alpha"]).toBe(alphaPkg);
    expect(stack.packagesByName["@test/prelude-alpha"]).toBe(alphaPkg);
    expect(Object.keys(stack.generatorsBySlug)).toEqual(["alpha"]);
    expect(stack.generatorsBySlug["alpha"]?.("(alpha-item \"hi\")")).toEqual({
      target: "alpha",
      source: "(alpha-item \"hi\")",
    });

    // Bootstrapped form descriptor is registered.
    expect(stack.prelude.descriptions.get("alpha-item")).toBeDefined();
    expect(stack.prelude.descriptions.get("beta-item")).toBeUndefined();

    // Package table maps name -> manifest + sources.
    expect(stack.packageTable["@test/prelude-alpha"]).toEqual({
      manifest: alphaPkg.formaManifest,
      sources: alphaPkg.sources,
    });

    // Effect layer provides AlphaService.
    const tag = Effect.runSync(
      Effect.gen(function* () {
        const svc = yield* AlphaService;
        return svc.tag();
      }).pipe(Effect.provide(stack.layer)),
    );
    expect(tag).toBe("alpha-ok");
  });

  test("composes an empty package list cleanly with Layer.empty", () => {
    const stack = composePreludePackages([]);

    expect(stack.packages).toEqual([]);
    expect(stack.packagesBySlug).toEqual({});
    expect(stack.generatorsBySlug).toEqual({});
    expect(stack.packageTable).toEqual({});
    expect(stack.modulePackageTable.packages).toEqual([]);
    expect(stack.moduleSources).toEqual([]);
    expect(Effect.runSync(Effect.succeed(42).pipe(Effect.provide(stack.layer)))).toBe(42);
  });

  test("stacks 2+ packages, deduplicates by name, and merges forms and generators", () => {
    const stack = composePreludePackages([alphaPkg, gammaPkg, alphaPkg]);

    expect(stack.packages.map((p) => p.name)).toEqual([
      "@test/prelude-alpha",
      "@test/prelude-gamma",
    ]);
    expect(stack.prelude.descriptions.get("alpha-item")).toBeDefined();
    expect(stack.prelude.descriptions.get("gamma-item")).toBeDefined();

    // Only alpha defines a generator; gamma omits it.
    expect(Object.keys(stack.generatorsBySlug)).toEqual(["alpha"]);
    expect(Object.keys(stack.packagesBySlug)).toEqual(["alpha", "gamma"]);
  });

  test("stacks real bundled preludes (email + elm) cleanly", () => {
    const emailPkg: FormaPreludePackage = {
      name: "@forma-language/prelude-email",
      slug: "email",
      version: "0.3.0",
      description: "Email rules prelude",
      formaManifest: makeManifest("@forma-language/prelude-email", { ".": "./src/prelude.lisp" }),
      sources: { "email.lisp": preludeSources["email.lisp"] },
      bootstrapOrder: ["email.lisp"],
    };
    const elmPkg: FormaPreludePackage = {
      name: "@forma-language/prelude-elm",
      slug: "elm",
      version: "0.3.0",
      description: "Elm app prelude",
      formaManifest: makeManifest("@forma-language/prelude-elm", { ".": "./src/prelude.lisp" }),
      sources: { "elm.lisp": preludeSources["elm.lisp"] },
      bootstrapOrder: ["elm.lisp"],
    };

    const stack = composePreludePackages([emailPkg, elmPkg]);
    expect(stack.prelude.descriptions.get("rule")).toBeDefined();
    expect(stack.prelude.descriptions.get("msg")).toBeDefined();
    expect(stack.prelude.descriptions.get("app")).toBeDefined();
    expect(Object.keys(stack.packagesBySlug)).toEqual(["email", "elm"]);
  });

  test("topologically orders packages by dependsOn regardless of input order", () => {
    // Pass beta BEFORE alpha even though beta depends on alpha (and BetaIR references AlphaIR).
    const stack = composePreludePackages([betaPkg, gammaPkg, alphaPkg]);

    expect(stack.packages.map((p) => p.name)).toEqual([
      "@test/prelude-alpha",
      "@test/prelude-beta",
      "@test/prelude-gamma",
    ]);

    // Both forms bootstrapped cleanly in dependency order.
    expect(stack.prelude.descriptions.get("alpha-item")).toBeDefined();
    expect(stack.prelude.descriptions.get("beta-item")).toBeDefined();
    expect(stack.prelude.descriptions.get("gamma-item")).toBeDefined();

    // Generators are indexed by slug.
    expect(stack.generatorsBySlug["beta"]?.("(beta-item)", { mode: "strict" })).toBe(
      "beta:strict:(beta-item)",
    );
  });

  test("topologically orders multi-level diamond dependency graphs", () => {
    const makeEmpty = (name: string, dependsOn?: readonly string[]): FormaPreludePackage => ({
      name,
      slug: name.replace(/^@test\//, ""),
      version: "0.1.0",
      description: name,
      formaManifest: makeManifest(name, { ".": "./index.lisp" }),
      sources: { "index.lisp": "" },
      bootstrapOrder: ["index.lisp"],
      ...(dependsOn ? { dependsOn } : {}),
    });

    const a = makeEmpty("@test/a");
    const b = makeEmpty("@test/b", ["@test/a"]);
    const c = makeEmpty("@test/c", ["@test/a"]);
    const d = makeEmpty("@test/d", ["@test/b", "@test/c"]);

    const stack = composePreludePackages([d, c, b, a]);
    const names = stack.packages.map((p) => p.name);
    expect(names.indexOf("@test/a")).toBeLessThan(names.indexOf("@test/b"));
    expect(names.indexOf("@test/a")).toBeLessThan(names.indexOf("@test/c"));
    expect(names.indexOf("@test/b")).toBeLessThan(names.indexOf("@test/d"));
    expect(names.indexOf("@test/c")).toBeLessThan(names.indexOf("@test/d"));
  });

  test("throws a clear Error when a package depends on an unknown package", () => {
    expect(() => composePreludePackages([betaPkg])).toThrow(
      /Prelude package "@test\/prelude-beta" depends on unknown package "@test\/prelude-alpha"/,
    );
  });

  test("throws a clear Error on direct, self, and multi-node dependency cycles", () => {
    const selfCycle: FormaPreludePackage = {
      ...gammaPkg,
      name: "@test/self",
      slug: "self",
      dependsOn: ["@test/self"],
    };
    expect(() => composePreludePackages([selfCycle])).toThrow(
      /Cyclic dependency detected.*@test\/self -> @test\/self/,
    );

    const cycleA: FormaPreludePackage = {
      ...gammaPkg,
      name: "@test/cycle-a",
      slug: "cycle-a",
      dependsOn: ["@test/cycle-b"],
    };
    const cycleB: FormaPreludePackage = {
      ...gammaPkg,
      name: "@test/cycle-b",
      slug: "cycle-b",
      dependsOn: ["@test/cycle-a"],
    };
    expect(() => composePreludePackages([cycleA, cycleB])).toThrow(
      /Cyclic dependency detected.*@test\/cycle-a -> @test\/cycle-b -> @test\/cycle-a/,
    );

    const n1: FormaPreludePackage = { ...gammaPkg, name: "@test/n1", slug: "n1", dependsOn: ["@test/n2"] };
    const n2: FormaPreludePackage = { ...gammaPkg, name: "@test/n2", slug: "n2", dependsOn: ["@test/n3"] };
    const n3: FormaPreludePackage = { ...gammaPkg, name: "@test/n3", slug: "n3", dependsOn: ["@test/n1"] };
    expect(() => composePreludePackages([n1, n2, n3])).toThrow(
      /Cyclic dependency detected.*@test\/n1 -> @test\/n2 -> @test\/n3 -> @test\/n1/,
    );
  });

  test("throws a clear Error when bootstrapOrder references a file missing from sources", () => {
    const broken: FormaPreludePackage = {
      ...gammaPkg,
      name: "@test/broken",
      slug: "broken",
      bootstrapOrder: ["missing.lisp"],
    };
    expect(() => composePreludePackages([broken])).toThrow(
      /Prelude package "@test\/broken" lists "missing\.lisp" in bootstrapOrder, but it is not present in sources/,
    );
  });

  test("merges Effect layers via Layer.mergeAll across stacked packages", () => {
    const stack = composePreludePackages([betaPkg, gammaPkg, alphaPkg]);

    const result = Effect.runSync(
      Effect.gen(function* () {
        const alpha = yield* AlphaService;
        const beta = yield* BetaService;
        return `${alpha.tag()}:${beta.multiply(7)}`;
      }).pipe(Effect.provide(stack.layer)),
    );

    expect(result).toBe("alpha-ok:21");
  });

  test("builds RFC 0020 packageTable and modulePackageTable so Forma modules can import from stacked packages", () => {
    const stack = composePreludePackages([betaPkg, gammaPkg, alphaPkg]);

    expect(Object.keys(stack.packageTable)).toEqual([
      "@test/prelude-alpha",
      "@test/prelude-beta",
      "@test/prelude-gamma",
    ]);
    expect(stack.packageTable["@test/prelude-alpha"]?.manifest).toEqual(alphaPkg.formaManifest);
    expect(stack.packageTable["@test/prelude-alpha"]?.sources).toEqual(alphaPkg.sources);
    expect(stack.packageTable["@test/prelude-gamma"]?.manifest).toEqual(gammaPkg.formaManifest);
    expect(stack.packageTable["@test/prelude-gamma"]?.sources).toEqual(gammaPkg.sources);

    // Verify end-to-end RFC 0020 module resolution against @forma-language/core/modules,
    // including gammaPkg whose manifest export "./src/prelude.lisp" maps from short key "gamma.lisp".
    const appSource = `
(import "@test/prelude-alpha" [AlphaIR])
(import "@test/prelude-gamma" [GammaIR])
(export make-alpha make-gamma)
(: make-alpha (-> String AlphaIR))
(define make-alpha [label] {:kind "Alpha" :label label})
(: make-gamma (-> Int GammaIR))
(define make-gamma [code] {:kind "Gamma" :code code})
`;
    const entry = { id: "app/main.lisp", source: appSource };
    const graph = resolveModuleGraph(
      entry,
      sourceModuleResolver([...stack.moduleSources, entry]),
      { packages: stack.modulePackageTable },
    );

    expect(graph.modules.map((m) => m.id)).toContain("pkg:@test/prelude-alpha/src/alpha.lisp");
    expect(graph.modules.map((m) => m.id)).toContain("pkg:@test/prelude-gamma/src/prelude.lisp");
    expect(checkModuleGraph(graph).diagnostics).toEqual([]);
  });
});
