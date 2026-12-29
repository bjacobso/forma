import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import ts from "typescript";
import { defaultBuiltins } from "../../src/builtins/index.js";
import { sharedBuiltins } from "../../src/builtins/shared.js";
import { KERNEL_BUILTINS } from "../../src/kernel/builtins.js";
import { builtinArithmeticOperators, builtinEmissions } from "../../src/mechanics/checked-contract.js";
import { builtinScheme } from "../../src/type/builtin-schemes.js";
import { effectBuiltinScheme } from "../../src/type/infer-effect.js";

function parseSwitchCases(relativePath: string, fnName: string): Set<string> {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  const sf = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest);
  const names = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) {
      names.add(node.expression.text);
    }
    ts.forEachChild(node, collect);
  };
  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node) && node.name?.text === fnName) ||
      (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === fnName)
    ) {
      collect(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/**
 * Builtins handled directly inside `effect-runner.ts`'s `evalBuiltin` switch
 * rather than `sharedBuiltins`, with the reason each cannot be shared yet.
 */
const EFFECT_RUNNER_EXCEPTIONS: Readonly<Record<string, string>> = {
  // Higher-order list ops: effect-runner invokes synchronous JS callbacks whereas
  // defaultBuiltins threads Effect-returning `apply` through `Effect.gen`.
  map: "synchronous JS callback vs Effect-returning apply in defaultBuiltins",
  filter: "synchronous JS callback vs Effect-returning apply in defaultBuiltins",
  reduce: "synchronous JS callback vs Effect-returning apply in defaultBuiltins",
  "every?": "synchronous JS callback vs Effect-returning apply in defaultBuiltins",
  "any?": "synchronous JS callback vs Effect-returning apply in defaultBuiltins",
  find: "synchronous JS callback and returns Effect Option.Option",

  // Effect Option representation (`Option.Option` vs pure evaluator's tagged Map / raw nil).
  first: "returns Effect Option.Option in Effect interpreter vs raw element/nil in pure evaluator",
  "get-or-else": "operates on Effect Option.Option",
  "is-some": "operates on Effect Option.Option",
  "is-none": "operates on Effect Option.Option",

  // Plain JS object Map/Record representation (pure evaluator uses ReadonlyMap + mapKey).
  keys: "plain JS object keys vs ReadonlyMap with KKeyword mapKeyValue in pure evaluator",
  vals: "plain JS object values vs ReadonlyMap in pure evaluator",
  dissoc: "plain JS object 2-arg delete vs variadic ReadonlyMap/KDictionary in pure evaluator",
  "has-key?": "plain JS object Object.hasOwn check (Effect-only)",

  // Effect library Duration & Schedule constructors (live Effect runtime objects).
  millis: "constructs Effect Duration",
  seconds: "constructs Effect Duration",
  minutes: "constructs Effect Duration",
  spaced: "constructs Effect Schedule",
  exponential: "constructs Effect Schedule",
  fixed: "constructs Effect Schedule",
  recurs: "constructs Effect Schedule",
  jittered: "constructs Effect Schedule",

  // JS-representation-specific string conversion.
  "to-string": "JS String(x) depends on Effect runtime representation (undefined, unboxed float)",
};

/**
 * Shared builtins emitted by special-cased paths in `effect-typescript.ts`
 * instead of `builtinEmissions`.
 */
const EFFECT_TS_SPECIAL_EMISSIONS: Readonly<Record<string, string>> = {
  "+": "emitted via builtinArithmeticOperators (`case \"arithmetic\"`)",
  "-": "emitted via builtinArithmeticOperators (`case \"arithmetic\"`)",
  "*": "emitted via builtinArithmeticOperators (`case \"arithmetic\"`)",
  min: "emitted via builtinArithmeticOperators (`case \"arithmetic\"`)",
  max: "emitted via builtinArithmeticOperators (`case \"arithmetic\"`)",
  "=": "emitted via `case \"equality\"` (`===` / `__formaEq`)",
  "!=": "emitted via `case \"equality\"` (`!==` / `!__formaEq`)",
};

/**
 * Shared builtins not directly registered under the same name in `defaultBuiltins`.
 */
const SHARED_ABSENT_FROM_DEFAULT_BUILTINS: Readonly<Record<string, string>> = {
  upcase: "legacy spelling split: defaultBuiltins registers `upper` (delegating to formaUpcase)",
  downcase: "legacy spelling split: defaultBuiltins registers `lower` (delegating to formaDowncase)",
  join: "legacy gap recorded in builtins/contracts.ts (HM/Effect only)",
  not: "expanded by preludes/kernel.lisp macro in pure VM (shares isFormaTruthy)",
  sum: "Effect-only pure numeric builtin (shares checkFormaInt)",
  "includes?": "legacy spelling split: defaultBuiltins registers `contains?` (delegating to formaIncludes)",
};

/**
 * Shared builtins whose HM scheme lives in `effectBuiltinScheme` rather than core `builtinScheme`.
 */
const SHARED_EFFECT_ONLY_HM_SCHEMES: Readonly<Record<string, string>> = {
  sum: "defined in type/infer-effect.ts effectBuiltinScheme",
  not: "defined in type/infer-effect.ts effectBuiltinScheme (core uses __not)",
  "empty?": "defined in type/infer-effect.ts effectBuiltinScheme and infer-collections.ts",
  "includes?": "defined in type/infer-effect.ts effectBuiltinScheme",
};

describe("shared builtin table consistency", () => {
  test("shared.ts is browser-safe and respects inward dependency boundaries", () => {
    const source = readFileSync(new URL("../../src/builtins/shared.ts", import.meta.url), "utf8");
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toMatch(/from\s+["']node:/);
    expect(codeOnly).not.toMatch(/from\s+["']\.\.\/mechanics\//);
    expect(codeOnly).not.toMatch(/from\s+["']\.\.\/type\//);
    expect(codeOnly).not.toMatch(/from\s+["']\.\.\/kernel\//);
    expect(codeOnly).not.toMatch(/\beval\s*\(/);
    expect(codeOnly).not.toMatch(/\bnew\s+Function\b/);
  });

  test("every Effect interpreter builtin is served by sharedBuiltins or declared in EFFECT_RUNNER_EXCEPTIONS", () => {
    const runnerBuiltinCases = parseSwitchCases("../../src/mechanics/effect-runner.ts", "evalBuiltin");
    const runnerArithCases = parseSwitchCases("../../src/mechanics/effect-runner.ts", "evalArithmetic");
    const runnerSpecialCases = parseSwitchCases("../../src/mechanics/effect-runner.ts", "evalSpecial");

    // evalArithmetic delegates entirely to sharedBuiltins — zero leftover inline cases.
    expect([...runnerArithCases]).toEqual([]);

    // evalSpecial handles only known special/value forms so builtins cannot bypass the table.
    expect([...runnerSpecialCases].sort()).toEqual([
      ":",
      "and",
      "cond",
      "fn",
      "if",
      "let",
      "match",
      "or",
      "some",
      "str",
    ]);

    // No case in effect-runner's evalBuiltin duplicates a sharedBuiltins entry.
    for (const name of runnerBuiltinCases) {
      expect(
        sharedBuiltins.has(name),
        `effect-runner.ts evalBuiltin still has inline case '${name}' even though sharedBuiltins serves it`,
      ).toBe(false);
      expect(
        name in EFFECT_RUNNER_EXCEPTIONS,
        `effect-runner.ts evalBuiltin handles '${name}', which is neither in sharedBuiltins nor in EFFECT_RUNNER_EXCEPTIONS`,
      ).toBe(true);
    }

    // No stale entries in EFFECT_RUNNER_EXCEPTIONS.
    for (const [name, reason] of Object.entries(EFFECT_RUNNER_EXCEPTIONS)) {
      expect(reason.length, `exception '${name}' must explain why it is not shared`).toBeGreaterThan(0);
      expect(
        sharedBuiltins.has(name),
        `EFFECT_RUNNER_EXCEPTIONS entry '${name}' is already in sharedBuiltins — remove it`,
      ).toBe(false);
      expect(
        runnerBuiltinCases.has(name),
        `stale EFFECT_RUNNER_EXCEPTIONS entry '${name}' is not a case in effect-runner.ts evalBuiltin`,
      ).toBe(true);
    }

    // Every builtin resolved by checked-contract (builtinEmissions, builtinArithmeticOperators, equality)
    // must be served by either sharedBuiltins or effect-runner's evalBuiltin exceptions.
    const effectReachable = new Set<string>([
      ...builtinEmissions.keys(),
      ...builtinArithmeticOperators.keys(),
      "=",
      "!=",
    ]);
    for (const name of effectReachable) {
      expect(
        sharedBuiltins.has(name) || runnerBuiltinCases.has(name),
        `Effect builtin '${name}' is in checked-contract/equality but neither in sharedBuiltins nor in effect-runner.ts`,
      ).toBe(true);
    }

    // Every sharedBuiltins entry must actually be reachable by the Effect interpreter.
    for (const name of sharedBuiltins.keys()) {
      expect(
        effectReachable.has(name),
        `sharedBuiltins entry '${name}' is not reachable in Effect checked-contract/equality`,
      ).toBe(true);
    }
  });

  test("every shared builtin has an HM type scheme", () => {
    const coreHmCases = parseSwitchCases("../../src/type/builtin-schemes.ts", "builtinScheme");
    const effectHmCases = parseSwitchCases("../../src/type/infer-effect.ts", "effectBuiltinScheme");
    const effectScheme = effectBuiltinScheme(builtinScheme);

    for (const name of sharedBuiltins.keys()) {
      expect(
        effectScheme(name),
        `shared builtin '${name}' has no HM type scheme in builtinScheme or effectBuiltinScheme`,
      ).toBeDefined();

      if (coreHmCases.has(name)) {
        expect(
          name in SHARED_EFFECT_ONLY_HM_SCHEMES,
          `stale SHARED_EFFECT_ONLY_HM_SCHEMES entry '${name}' now has a core builtinScheme`,
        ).toBe(false);
      } else {
        expect(
          effectHmCases.has(name) && name in SHARED_EFFECT_ONLY_HM_SCHEMES,
          `shared builtin '${name}' is missing from core builtinScheme and not declared in SHARED_EFFECT_ONLY_HM_SCHEMES`,
        ).toBe(true);
      }
    }

    for (const name of Object.keys(SHARED_EFFECT_ONLY_HM_SCHEMES)) {
      expect(sharedBuiltins.has(name), `stale SHARED_EFFECT_ONLY_HM_SCHEMES entry '${name}'`).toBe(true);
    }

    // Every builtin in effectBuiltinScheme must be handled by Effect runtime (sharedBuiltins,
    // EFFECT_RUNNER_EXCEPTIONS, or dedicated `assoc` call kind).
    const runnerBuiltinCases = parseSwitchCases("../../src/mechanics/effect-runner.ts", "evalBuiltin");
    for (const name of effectHmCases) {
      expect(
        sharedBuiltins.has(name) || runnerBuiltinCases.has(name) || name === "assoc",
        `effectBuiltinScheme defines '${name}', which is neither in sharedBuiltins nor handled by effect-runner.ts`,
      ).toBe(true);
    }
  });

  test("every shared builtin has a builtinEmissions entry or declared special Effect TS emission", () => {
    for (const name of sharedBuiltins.keys()) {
      const hasEmission = builtinEmissions.has(name);
      const isSpecial = name in EFFECT_TS_SPECIAL_EMISSIONS;
      expect(
        hasEmission || isSpecial,
        `shared builtin '${name}' has neither a builtinEmissions entry nor an EFFECT_TS_SPECIAL_EMISSIONS declaration`,
      ).toBe(true);
      expect(
        hasEmission && isSpecial,
        `shared builtin '${name}' has a builtinEmissions entry — remove it from EFFECT_TS_SPECIAL_EMISSIONS`,
      ).toBe(false);
    }

    for (const [name, reason] of Object.entries(EFFECT_TS_SPECIAL_EMISSIONS)) {
      expect(reason.length, `special emission '${name}' must explain its emission path`).toBeGreaterThan(0);
      expect(sharedBuiltins.has(name), `stale EFFECT_TS_SPECIAL_EMISSIONS entry '${name}'`).toBe(true);
    }

    // All arithmetic operators must be served by sharedBuiltins.
    for (const op of builtinArithmeticOperators.keys()) {
      expect(sharedBuiltins.has(op), `builtinArithmeticOperators entry '${op}' must be in sharedBuiltins`).toBe(true);
    }
  });

  test("defaultBuiltins coverage of sharedBuiltins matches explicit exception list", () => {
    const runtimeNames = new Set(Object.keys(defaultBuiltins));
    for (const name of sharedBuiltins.keys()) {
      const inRuntime = runtimeNames.has(name);
      const inAbsent = name in SHARED_ABSENT_FROM_DEFAULT_BUILTINS;
      expect(
        inRuntime || inAbsent,
        `shared builtin '${name}' is absent from defaultBuiltins and not listed in SHARED_ABSENT_FROM_DEFAULT_BUILTINS`,
      ).toBe(true);
      expect(
        inRuntime && inAbsent,
        `shared builtin '${name}' is now in defaultBuiltins — remove it from SHARED_ABSENT_FROM_DEFAULT_BUILTINS`,
      ).toBe(false);
    }
    for (const name of Object.keys(SHARED_ABSENT_FROM_DEFAULT_BUILTINS)) {
      expect(sharedBuiltins.has(name), `stale SHARED_ABSENT_FROM_DEFAULT_BUILTINS entry '${name}'`).toBe(true);
    }
  });

  test("KERNEL_BUILTINS names are a subset of known builtins and cover core shared builtins", () => {
    const coreHmCases = parseSwitchCases("../../src/type/builtin-schemes.ts", "builtinScheme");
    const effectHmCases = parseSwitchCases("../../src/type/infer-effect.ts", "effectBuiltinScheme");
    const kernelIntrinsics = new Set(["__vector", "succeed", "__float"]);

    const knownBuiltins = new Set<string>([
      ...Object.keys(defaultBuiltins),
      ...sharedBuiltins.keys(),
      ...coreHmCases,
      ...effectHmCases,
      ...builtinEmissions.keys(),
      ...builtinArithmeticOperators.keys(),
      ...kernelIntrinsics,
    ]);

    for (const [name, entry] of KERNEL_BUILTINS) {
      expect(
        knownBuiltins.has(name),
        `KERNEL_BUILTINS entry '${name}' is not in any known builtin layer`,
      ).toBe(true);
      if (entry.source === "core-intrinsic") {
        expect(kernelIntrinsics.has(name), `unexpected core-intrinsic '${name}' in KERNEL_BUILTINS`).toBe(true);
      } else {
        expect(
          coreHmCases.has(name),
          `KERNEL_BUILTINS entry '${name}' has source '${entry.source}' but is missing from builtinScheme`,
        ).toBe(true);
      }
    }

    // Every shared builtin with a core HM scheme must also be in KERNEL_BUILTINS.
    for (const name of sharedBuiltins.keys()) {
      if (coreHmCases.has(name)) {
        expect(
          KERNEL_BUILTINS.has(name),
          `shared builtin '${name}' has a core HM scheme but is missing from KERNEL_BUILTINS`,
        ).toBe(true);
      }
    }
  });
});
