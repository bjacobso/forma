/**
 * Ratchet test for type-projection fallbacks in `mechanics/checked.ts`,
 * `mechanics/hm-projection.ts`, `mechanics/effect-typescript.ts`, and
 * `mechanics/effect-runner.ts`.
 *
 * Every fallback/guess site in `checked.ts` must pass through `fallbackType`
 * with a literal reason code from `PROJECTION_FALLBACK_REASONS`. Adding a new
 * guess fails this test; removing one requires lowering the pinned counts and
 * runtime hit sets below.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { generateClusterProgram } from "@forma-language/prelude-cluster";
import { generateEmailProgram } from "@forma-language/prelude-email";
import { generateElmProgram } from "@forma-language/prelude-elm";
import { generateHttpApiProgram } from "@forma-language/prelude-http-api";
import { generateEffectSystem } from "../../src/EffectSystem.js";
import { elaborateEffectProgram } from "../../src/Mechanics.js";
import {
  observeProjectionFallbacks,
  projectCheckedMechanics,
  PROJECTION_FALLBACK_REASONS,
  type ProjectionFallbackReason,
} from "../../src/mechanics/checked.js";
import { checkEffectProgram } from "../../src/type/effect-check.js";
import { registerDefaultEffectLibraries } from "../helpers/register-effect-libraries.js";

registerDefaultEffectLibraries();

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = resolve(packageDir, "../..");
const checkedSrc = readFileSync(resolve(packageDir, "src/mechanics/checked.ts"), "utf8");
const hmProjSrc = readFileSync(resolve(packageDir, "src/mechanics/hm-projection.ts"), "utf8");
const emitTsSrc = readFileSync(resolve(packageDir, "src/mechanics/effect-typescript.ts"), "utf8");
const runnerSrc = readFileSync(resolve(packageDir, "src/mechanics/effect-runner.ts"), "utf8");

describe("type projection fallback ratchet", () => {
  test("pins the exact set of fallback reason codes and static call-site counts in checked.ts", () => {
    const expectedReasons: readonly ProjectionFallbackReason[] = [
      "detached-or-error-ir",
      "synthesized-span-collision",
      "partial-handle-reqs",
    ];
    expect([...PROJECTION_FALLBACK_REASONS]).toEqual(expectedReasons);

    const allCalls = [...checkedSrc.matchAll(/\.fallbackType\(/g)];
    const literalCalls = [...checkedSrc.matchAll(/\.fallbackType\(\s*"([^"]+)"/g)];
    // Every call site must pass a static string literal reason code.
    expect(literalCalls.length).toBe(allCalls.length);

    const counts: Record<string, number> = {};
    for (const match of literalCalls) {
      const reason = match[1]!;
      counts[reason] = (counts[reason] ?? 0) + 1;
    }

    expect(counts).toEqual({
      "detached-or-error-ir": 35,
      "synthesized-span-collision": 7,
      "partial-handle-reqs": 1,
    });
    expect(literalCalls.length).toBe(43);
  });

  test("pins raw tUnknown and consumer type-recomputation counts", () => {
    // Subtract 1 for the import specifier in checked.ts and hm-projection.ts.
    const checkedUnknowns = (checkedSrc.match(/\btUnknown\b/g)?.length ?? 0) - 1;
    const hmProjUnknowns = (hmProjSrc.match(/\btUnknown\b/g)?.length ?? 0) - 1;
    const emitTsUnwrapCalls = emitTsSrc.match(/\bunwrapEffectType\(/g)?.length ?? 0;
    const emitTsTypeArgCalls = emitTsSrc.match(/\btypeArg\(/g)?.length ?? 0;
    const runnerEffectUnwrap = runnerSrc.match(/type\.kind === "effect" \? type\.success : type/g)?.length ?? 0;

    expect(checkedUnknowns).toBe(22);
    expect(hmProjUnknowns).toBe(3);
    expect(emitTsUnwrapCalls).toBe(0);
    expect(emitTsTypeArgCalls).toBe(0);
    expect(runnerEffectUnwrap).toBe(0);
  });

  test("pins runtime-hit fallback reasons across conformance/backend-parity/cases", () => {
    const casesDir = resolve(repoRoot, "conformance/backend-parity/cases");
    const files = readdirSync(casesDir)
      .filter((f) => f.endsWith(".lisp"))
      .sort();
    expect(files.length).toBeGreaterThan(0);

    const hitReasons = new Set<ProjectionFallbackReason>();
    observeProjectionFallbacks(
      (event) => {
        expect(event.mode).toBe("checked-ok");
        hitReasons.add(event.reason);
      },
      () => {
        for (const file of files) {
          const source = readFileSync(resolve(casesDir, file), "utf8");
          const result = elaborateEffectProgram(source, { sourceId: `cases/${file}` });
          expect(result.ok, file).toBe(true);
        }
      },
    );

    expect([...hitReasons].sort()).toEqual([]);
  });

  test("pins runtime-hit fallback reasons across conformance/effect-typescript/cases", () => {
    const casesDir = resolve(repoRoot, "conformance/effect-typescript/cases");
    const dirs = readdirSync(casesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(resolve(casesDir, entry.name, "harness.ts")))
      .map((entry) => entry.name)
      .sort();
    expect(dirs.length).toBeGreaterThan(0);

    const hitReasons = new Set<ProjectionFallbackReason>();
    observeProjectionFallbacks(
      (event) => {
        expect(event.mode).toBe("checked-ok");
        hitReasons.add(event.reason);
      },
      () => {
        for (const name of dirs) {
          const dir = resolve(casesDir, name);
          const source = readFileSync(resolve(dir, "program.lisp"), "utf8");
          const sourceId = `cases/${name}/program.lisp`;
          const res = existsSync(resolve(dir, "effect-system.json"))
            ? generateEffectSystem(source, { sourceId })
            : existsSync(resolve(dir, "cluster.json"))
              ? generateClusterProgram(source, { sourceId })
              : existsSync(resolve(dir, "elm.json"))
                ? generateElmProgram(source, { sourceId })
                : existsSync(resolve(dir, "email.json"))
                  ? generateEmailProgram(source, { sourceId })
                  : existsSync(resolve(dir, "http-api.json"))
                    ? generateHttpApiProgram(source, { sourceId })
                    : elaborateEffectProgram(source, { sourceId });
          expect(res.ok, name).toBe(true);
        }
      },
    );

    expect([...hitReasons].sort()).toEqual(["synthesized-span-collision"]);
  });

  test("fails loudly with node kind and span when a checked ok program misses an HM type", () => {
    const source = `(: f (-> Int Int))\n(define f [x] (+ x 1))`;
    const elaborated = elaborateEffectProgram(source, { sourceId: "invariant.lisp" });
    expect(elaborated.ok).toBe(true);
    const hm = checkEffectProgram(source, { sourceId: "invariant.lisp" });
    expect(hm.ok).toBe(true);
    const emptyHm = { ...hm, spanTypes: new Map() };
    expect(() =>
      projectCheckedMechanics(elaborated.declarations, emptyHm, "invariant.lisp"),
    ).toThrow(/Projection invariant \(List:.*at invariant\.lisp:\d+-\d+\)/);
  });
});
