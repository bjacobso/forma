import { generateEffectProgram } from "@forma-language/core/mechanics";
import { elmCommandSource, elmCommandBrokenSource } from "./elmPageSources";
import { generateEmailProgram } from "@forma-language/prelude-email";
import { warmupLaneTypoSource, warmupSource } from "./emailPageSources";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { homeSnippetDir, homeSnippets, elmPageSnippets, elmSnippetDir, emailPageSnippets, emailSnippetDir } from "./docsSnippets";
import { effectPageSnippets, effectSnippetDir, typecheck } from "./effectPageSnippets";
import { clojurePageSnippets, clojureSnippetDir } from "./clojurePageSnippets";

const repoRoot = resolve(import.meta.dirname, "../../..");
const snippetDir = resolve(repoRoot, homeSnippetDir);
const update = process.env.UPDATE_HOME_SNIPPETS === "1";

describe("docs homepage snippets", () => {
  const snippets = homeSnippets();

  if (update) {
    mkdirSync(snippetDir, { recursive: true });
    for (const [name, content] of Object.entries(snippets)) {
      writeFileSync(resolve(snippetDir, name), content);
    }
  }

  test("contain exactly the generated files", () => {
    expect(readdirSync(snippetDir).sort()).toEqual(Object.keys(snippets).sort());
  });

  test.each(Object.keys(snippets))("%s matches engine output", (name) => {
    expect(
      readFileSync(resolve(snippetDir, name), "utf8"),
      "Run `pnpm --filter @forma-language/website snippets:home` to regenerate.",
    ).toBe(snippets[name]);
  });


});

describe("docs /clojure page snippets", () => {
  const snippets = clojurePageSnippets();
  const dir = resolve(repoRoot, clojureSnippetDir);

  if (update) {
    mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(snippets)) {
      writeFileSync(resolve(dir, name), content);
    }
  }

  test("contain exactly the generated files", () => {
    expect(readdirSync(dir).sort()).toEqual(Object.keys(snippets).sort());
  });

  test.each(Object.keys(snippets))("%s matches engine output", (name) => {
    expect(
      readFileSync(resolve(dir, name), "utf8"),
      "Run `pnpm --filter @forma-language/website snippets:home` to regenerate.",
    ).toBe(snippets[name]);
  });

  test("the page shows every generated snippet and the fixture sources", () => {
    const page = readFileSync(resolve(repoRoot, "docs/clojure.md"), "utf8");
    for (const name of Object.keys(snippets)) {
      expect(page).toContain(`snippets/clojure/${name}`);
    }
    // The page shows the fixtures themselves, so neither can drift alone.
    expect(page).toContain("conformance/clojure-spellings/orders.lisp");
    expect(page).toContain("conformance/clojure-spellings\"");
    expect(page).toContain("@/../preludes/modules/clojure.lisp");
  });
});

describe("docs /effect page snippets", () => {
  const snippets = effectPageSnippets();
  const dir = resolve(repoRoot, effectSnippetDir);

  if (update) {
    mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(snippets)) {
      writeFileSync(resolve(dir, name), content);
    }
  }

  test("contain exactly the generated files", () => {
    expect(readdirSync(dir).sort()).toEqual(Object.keys(snippets).sort());
  });

  test.each(Object.keys(snippets))("%s matches engine output", (name) => {
    expect(
      readFileSync(resolve(dir, name), "utf8"),
      "Run `pnpm --filter @forma-language/website snippets:home` to regenerate.",
    ).toBe(snippets[name]);
  });

  test("the generated example typechecks under the strict suite settings", () => {
    expect(typecheck(snippets["orders.ts"]!, "orders.ts")).toEqual([]);
  }, 30_000);

  test("the page's size claim matches the table", () => {
    const total = snippets["sizes.md"]!.match(/\*\*All cases\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\*/);
    expect(total).not.toBeNull();
    const ratio = (Number(total![2]) / Number(total![1])).toFixed(1);
    const page = readFileSync(resolve(repoRoot, "docs/effect.md"), "utf8");
    expect(page).toContain(`about ${ratio} times as many lines`);
  });

  test("the remaining static examples use the generated snippets", () => {
    const page = readFileSync(resolve(repoRoot, "docs/effect.md"), "utf8");
    for (const name of ["orders.lisp", "strict.lisp", "strict.lisp.txt", "strict.tsc.txt", "sizes.md"]) {
      expect(snippets[name]).toBeDefined();
      expect(page).toContain(`snippets/effect/${name}`);
    }
  });
});


describe("docs /elm page snippets", () => {
  test("the live command edit produces one located undeclared failure", () => {
    expect(generateEffectProgram(elmCommandSource).diagnostics).toEqual([]);
    const result = generateEffectProgram(elmCommandBrokenSource);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ code: "mechanics/undeclared-error", span: { startLine: 10 } });
  });
  const snippets = elmPageSnippets();
  const dir = resolve(repoRoot, elmSnippetDir);
  if (update) {
    mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(snippets)) writeFileSync(resolve(dir, name), content);
  }
  test("contains exactly the generated files", () => {
    expect(readdirSync(dir).sort()).toEqual(Object.keys(snippets).sort());
  });
  test.each(Object.keys(snippets))("%s matches engine output", name => {
    expect(readFileSync(resolve(dir, name), "utf8")).toBe(snippets[name]);
  });
  test("output typechecks against the pinned Foldkit under strict settings", () => {
    expect(typecheck(snippets["counter.ts"]!, "elm-counter.ts")).toEqual([]);
  }, 30_000);
  test("the documented source matches the executed conformance case", () => {
    expect(snippets["counter.lisp"]).toBe(readFileSync(resolve(repoRoot, "conformance/effect-typescript/cases/elm-counter/program.lisp"), "utf8"));
  });
});

describe("docs /email page snippets", () => {
  test("the live lane edit produces one located type mismatch", () => {
    expect(generateEmailProgram(warmupSource).diagnostics).toEqual([]);
    const result = generateEmailProgram(warmupLaneTypoSource);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]).toMatchObject({ code: "typecheck/type-mismatch", span: { startLine: 8 } });
  });
  const snippets = emailPageSnippets();
  const dir = resolve(repoRoot, emailSnippetDir);
  if (update) {
    mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(snippets)) writeFileSync(resolve(dir, name), content);
  }
  test("contains exactly the generated files", () => {
    expect(readdirSync(dir).sort()).toEqual(Object.keys(snippets).sort());
  });
  test.each(Object.keys(snippets))("%s matches engine output", name => {
    expect(readFileSync(resolve(dir, name), "utf8")).toBe(snippets[name]);
  });
  test("output typechecks under the strict suite settings", () => {
    expect(typecheck(snippets["warmup.ts"]!, "warmup.ts")).toEqual([]);
  }, 30_000);
  test("the documented source matches the executed conformance case", () => {
    expect(`${warmupSource}\n`).toBe(readFileSync(resolve(repoRoot, "conformance/effect-typescript/cases/email-warmup/program.lisp"), "utf8"));
  });
  test("the page imports every generated snippet and the bundled prelude", () => {
    const page = readFileSync(resolve(repoRoot, "docs/email.md"), "utf8");
    for (const name of Object.keys(snippets)) expect(page).toContain(`snippets/email/${name}`);
    expect(page).toContain("<<< @/../preludes/email.lisp");
  });
});
