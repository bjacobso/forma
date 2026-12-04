import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { parseToSExpr } from "../src/reader/index.js";
import { Num, SSet, type Loc, type SExpr } from "../src/reader/types.js";
import type { WorkflowValue } from "../src/verification/bounded-explorer.js";
import {
  ConcreteEvalError,
  NONE,
  bindKnown,
  bindUnknown,
  emptyPartialEnv,
  evalConcrete,
  isKnownBinding,
  isOptionNone,
  isOptionSome,
  isVerdictFalse,
  isVerdictTrue,
  isVerdictUnknown,
  judge,
  lookupBinding,
  partialEnvFromRecord,
  partialEval,
  residualize,
  some,
  valuesEqual,
  type PartialEnv,
} from "../src/verification/partial-eval.js";

function parseExpr(source: string): SExpr {
  return Effect.runSync(parseToSExpr(source));
}

/** Deterministic Mulberry32 PRNG for reproducible soundness tests. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function evalOutcome(
  expr: SExpr,
  env: Readonly<Record<string, WorkflowValue>>,
): { readonly ok: true; readonly value: WorkflowValue } | { readonly ok: false; readonly error: ConcreteEvalError } {
  try {
    return { ok: true, value: evalConcrete(expr, env) };
  } catch (err) {
    if (err instanceof ConcreteEvalError) {
      return { ok: false, error: err };
    }
    throw err;
  }
}

describe("3-valued partial evaluation (partial-eval)", () => {
  describe("short-circuiting and boolean logic", () => {
    it("short-circuits (and false unknown) to False", () => {
      const expr = parseExpr("(and false unknownVar)");
      const env = emptyPartialEnv();

      expect(isVerdictFalse(judge(expr, env))).toBe(true);
      const res = residualize(expr, env);
      expect(res._tag).toBe("Bool");
      if (res._tag === "Bool") expect(res.value).toBe(false);
    });

    it("short-circuits (or true unknown) to True", () => {
      const expr = parseExpr("(or true unknownVar)");
      const env = emptyPartialEnv();

      expect(isVerdictTrue(judge(expr, env))).toBe(true);
      const res = residualize(expr, env);
      expect(res._tag).toBe("Bool");
      if (res._tag === "Bool") expect(res.value).toBe(true);
    });

    it("short-circuits (implies false unknown) to True", () => {
      const expr = parseExpr("(implies false (http-get unknownUrl))");
      expect(isVerdictTrue(judge(expr, emptyPartialEnv()))).toBe(true);
    });

    it("short-circuits past unsupported operations in dead branches", () => {
      expect(
        isVerdictFalse(judge(parseExpr("(and false (native-effect x))"), emptyPartialEnv())),
      ).toBe(true);
      expect(
        isVerdictTrue(judge(parseExpr("(or true (native-effect x))"), emptyPartialEnv())),
      ).toBe(true);
      expect(
        isVerdictTrue(judge(parseExpr("(if true true (native-effect x))"), emptyPartialEnv())),
      ).toBe(true);
      expect(
        isVerdictFalse(judge(parseExpr("(if false (native-effect x) false)"), emptyPartialEnv())),
      ).toBe(true);
    });

    it("simplifies known truthy prefixes in and, and known falsy prefixes in or", () => {
      const env = partialEnvFromRecord({ a: true, b: false });
      const andRes = residualize(parseExpr("(and a true x)"), env);
      expect(andRes._tag).toBe("Sym");
      if (andRes._tag === "Sym") expect(andRes.name).toBe("x");

      const orRes = residualize(parseExpr("(or b false y)"), env);
      expect(orRes._tag).toBe("Sym");
      if (orRes._tag === "Sym") expect(orRes.name).toBe("y");
    });

    it("does NOT turn (and nil unknown) or (or 42 unknown) into False/True verdicts", () => {
      const andNil = judge(parseExpr("(and nil x)"), emptyPartialEnv());
      expect(isVerdictUnknown(andNil)).toBe(true);
      if (isVerdictUnknown(andNil)) {
        expect(andNil.reason.kind).toBe("non-boolean");
      }

      const orNum = judge(parseExpr("(or 42 x)"), emptyPartialEnv());
      expect(isVerdictUnknown(orNum)).toBe(true);
      if (isVerdictUnknown(orNum)) {
        expect(orNum.reason.kind).toBe("non-boolean");
      }
    });

    it("preserves unknown before falsy in (and x false) for soundness when x may be nil", () => {
      const expr = parseExpr("(and x false y)");
      const res = residualize(expr, emptyPartialEnv());
      // Drops dead tail `y`, keeps `(and x false)`
      expect(res._tag).toBe("List");
      if (res._tag === "List") {
        expect(res.items).toHaveLength(3);
      }
      // Concrete check: when x = null, (and nil false y) === null, not false!
      expect(evalConcrete(res, { x: null })).toBeNull();
      expect(evalConcrete(res, { x: true })).toBe(false);
      expect(isVerdictUnknown(judge(expr, emptyPartialEnv()))).toBe(true);
    });

    it("short-circuits every? and some/any? over known vectors", () => {
      const env = partialEnvFromRecord({ xs: [0, 1] });
      const everyExpr = parseExpr(
        "(every? (fn [x] (if (= x 0) false (unsupported-op x))) xs)",
      );
      expect(isVerdictFalse(judge(everyExpr, env))).toBe(true);

      const someExpr = parseExpr(
        "(some (fn [x] (if (= x 0) true (unsupported-op x))) xs)",
      );
      expect(isVerdictTrue(judge(someExpr, env))).toBe(true);
    });
  });

  describe("PartialEnv: Option/None vs nil vs unknown distinction", () => {
    it("distinguishes known None, known Some, known nil, and absent/unknown bindings", () => {
      const env = partialEnvFromRecord(
        {
          optNone: NONE,
          optSome: some(42),
          optSomeNil: some(null),
          nilVal: null,
        },
        ["explicitUnknown"],
      );

      expect(isKnownBinding(env, "optNone")).toBe(true);
      expect(isKnownBinding(env, "optSome")).toBe(true);
      expect(isKnownBinding(env, "optSomeNil")).toBe(true);
      expect(isKnownBinding(env, "nilVal")).toBe(true);
      expect(isKnownBinding(env, "explicitUnknown")).toBe(false);
      expect(isKnownBinding(env, "absent")).toBe(false);

      expect(lookupBinding(env, "optNone")).toEqual({ _tag: "Known", value: NONE });
      expect(lookupBinding(env, "nilVal")).toEqual({ _tag: "Known", value: null });
      expect(lookupBinding(env, "absent")._tag).toBe("Unknown");

      expect(isOptionNone(NONE)).toBe(true);
      expect(isOptionNone(null)).toBe(false);
      expect(isOptionSome(some(42))).toBe(true);
      expect(isOptionSome(NONE)).toBe(false);

      // (= optNone None) is True, (= nilVal None) is False, (= absent None) is Unknown
      expect(isVerdictTrue(judge(parseExpr("(= optNone None)"), env))).toBe(true);
      expect(isVerdictFalse(judge(parseExpr("(= nilVal None)"), env))).toBe(true);
      expect(isVerdictUnknown(judge(parseExpr("(= absent None)"), env))).toBe(true);

      // (nil? nilVal) is True, (nil? optNone) is False, (nil? absent) is Unknown
      expect(isVerdictTrue(judge(parseExpr("(nil? nilVal)"), env))).toBe(true);
      expect(isVerdictFalse(judge(parseExpr("(nil? optNone)"), env))).toBe(true);
      expect(isVerdictUnknown(judge(parseExpr("(nil? absent)"), env))).toBe(true);
    });

    it("supports bindKnown and bindUnknown overriding outer bindings", () => {
      const base = partialEnvFromRecord({ x: true });
      const shadowed = bindUnknown(base, "x", "masked");
      expect(isVerdictTrue(judge(parseExpr("x"), base))).toBe(true);
      const v = judge(parseExpr("x"), shadowed);
      expect(isVerdictUnknown(v)).toBe(true);
      if (isVerdictUnknown(v)) {
        expect(v.reason.kind).toBe("missing-binding");
        expect(v.reason.symbol).toBe("x");
      }

      const restored = bindKnown(shadowed, "x", false);
      expect(isVerdictFalse(judge(parseExpr("x"), restored))).toBe(true);
    });
  });

  describe("nested let, if, cond, and match", () => {
    it("evaluates and residualizes nested let bindings with sequential scoping", () => {
      const expr = parseExpr(`
        (let [a 2
              b (+ a 3)
              c (+ b x)]
          (if (= b 5)
            (> c 10)
            (unsupported-op c)))
      `);
      const env = emptyPartialEnv();
      const res = residualize(expr, env);

      // `a` and `b` fold away, dead `else` branch disappears, `c` remains residual
      expect(evalConcrete(res, { x: 6 })).toBe(true);
      expect(evalConcrete(res, { x: 5 })).toBe(false);
      expect(isVerdictUnknown(judge(expr, env))).toBe(true);

      // Once x is known, verdict becomes definite
      expect(isVerdictTrue(judge(expr, partialEnvFromRecord({ x: 6 })))).toBe(true);
      expect(isVerdictFalse(judge(expr, partialEnvFromRecord({ x: 5 })))).toBe(true);
    });

    it("respects let shadowing when an inner binding is unknown", () => {
      const env = partialEnvFromRecord({ x: true });
      const expr = parseExpr("(let [x unknownInput] x)");
      const v = judge(expr, env);
      expect(isVerdictUnknown(v)).toBe(true);
      expect(evalConcrete(residualize(expr, env), { unknownInput: false })).toBe(false);
    });

    it("evaluates match on known Option values and eliminates dead arms", () => {
      const expr = parseExpr(`
        (match maybeUser
          None false
          (Some u) (= u.role "admin"))
      `);

      expect(
        isVerdictFalse(judge(expr, partialEnvFromRecord({ maybeUser: NONE }))),
      ).toBe(true);
      expect(
        isVerdictTrue(
          judge(expr, partialEnvFromRecord({ maybeUser: some({ role: "admin" }) })),
        ),
      ).toBe(true);
      expect(
        isVerdictFalse(
          judge(expr, partialEnvFromRecord({ maybeUser: some({ role: "guest" }) })),
        ),
      ).toBe(true);

      const unknownVerdict = judge(expr, emptyPartialEnv());
      expect(isVerdictUnknown(unknownVerdict)).toBe(true);
      if (isVerdictUnknown(unknownVerdict)) {
        expect(unknownVerdict.reason.kind).toBe("missing-binding");
      }
    });

    it("simplifies match over (Some unknown) by dropping None arm and binding inner expr", () => {
      const expr = parseExpr(`
        (match (Some x)
          None (unsupported-op x)
          (Some v) (= (+ v 1) 10))
      `);
      const res = residualize(expr, emptyPartialEnv());
      expect(evalConcrete(res, { x: 9 })).toBe(true);
      expect(evalConcrete(res, { x: 2 })).toBe(false);
    });

    it("respects match pattern variable shadowing of outer known bindings", () => {
      const env = partialEnvFromRecord({ v: 100 });
      const expr = parseExpr("(match opt None false (Some v) (= v 100))");
      expect(isVerdictUnknown(judge(expr, env))).toBe(true);
      expect(evalConcrete(residualize(expr, env), { opt: some(1) })).toBe(false);
      expect(evalConcrete(residualize(expr, env), { opt: some(100) })).toBe(true);
    });

    it("handles cond with known falsy clauses dropped and known truthy clauses selected", () => {
      const expr = parseExpr(`
        (cond
          (= status "draft") false
          (= status "approved") (= rev expectedRev)
          :else false)
      `);
      const env = partialEnvFromRecord({ status: "approved", rev: "v2" });
      const res = residualize(expr, env);
      expect(evalConcrete(res, { expectedRev: "v2" })).toBe(true);
      expect(evalConcrete(res, { expectedRev: "v1" })).toBe(false);
    });

    it("handles nested map/vector patterns and dotted field access", () => {
      const expr = parseExpr(`
        (match state
          {:revision "v2" :flags [true f]} f
          _ false)
      `);
      expect(
        isVerdictTrue(
          judge(
            expr,
            partialEnvFromRecord({ state: { revision: "v2", flags: [true, true] } }),
          ),
        ),
      ).toBe(true);
      expect(
        isVerdictFalse(
          judge(
            expr,
            partialEnvFromRecord({ state: { revision: "v1", flags: [true, true] } }),
          ),
        ),
      ).toBe(true);
    });
  });

  describe("unsupported operations and error reasons", () => {
    it("yields Unknown with unsupported-op for operations outside the decidable subset", () => {
      const v = judge(parseExpr("(http-get \"https://example.com\")"), emptyPartialEnv());
      expect(isVerdictUnknown(v)).toBe(true);
      if (isVerdictUnknown(v)) {
        expect(v.reason.kind).toBe("unsupported-op");
        expect(v.reason.operation).toBe("http-get");
      }
    });

    it("yields Unknown with unsupported-op for float literals and set literals", () => {
      const vFloat = judge(parseExpr("(= 1.5 1.5)"), emptyPartialEnv());
      expect(isVerdictUnknown(vFloat)).toBe(true);
      if (isVerdictUnknown(vFloat)) {
        expect(vFloat.reason.kind).toBe("unsupported-op");
      }

      const loc: Loc = { start: 0, end: 0, line: 1, col: 1 };
      const setExpr = SSet([Num(1, loc), Num(2, loc)], loc);
      const vSet = judge(setExpr, emptyPartialEnv());
      expect(isVerdictUnknown(vSet)).toBe(true);
      if (isVerdictUnknown(vSet)) {
        expect(vSet.reason.kind).toBe("unsupported-op");
      }
    });

    it("yields Unknown with non-boolean when expression reduces to non-boolean value", () => {
      for (const src of ["42", '"hello"', "nil", "None", "(Some 1)", "[1 2]", "{:a 1}"]) {
        const v = judge(parseExpr(src), emptyPartialEnv());
        expect(isVerdictUnknown(v)).toBe(true);
        if (isVerdictUnknown(v)) {
          expect(v.reason.kind).toBe("non-boolean");
        }
      }
    });

    it("yields Unknown with type-error for ill-typed comparisons or arithmetic", () => {
      const v = judge(parseExpr('(< "abc" 5)'), emptyPartialEnv());
      expect(isVerdictUnknown(v)).toBe(true);
      if (isVerdictUnknown(v)) {
        expect(v.reason.kind).toBe("type-error");
      }
    });

    it("yields Unknown with unmatched-pattern when no match arm matches", () => {
      const v = judge(parseExpr("(match 3 1 true 2 false)"), emptyPartialEnv());
      expect(isVerdictUnknown(v)).toBe(true);
      if (isVerdictUnknown(v)) {
        expect(v.reason.kind).toBe("unmatched-pattern");
      }
    });

    it("preserves let bindings when referenced inside an unsupported operation", () => {
      const expr = parseExpr("(let [x 10] (custom-op x))");
      const res = partialEval(expr, emptyPartialEnv());
      expect(res.known).toBe(false);
      expect(res.expr._tag).toBe("List");
      if (res.expr._tag === "List") {
        expect(res.expr.items[0]?._tag).toBe("Sym");
        if (res.expr.items[0]?._tag === "Sym") {
          expect(res.expr.items[0].name).toBe("let");
        }
      }
    });
  });

  describe("deterministic seeded generated soundness tests", () => {
    const BOOL_VARS = ["b0", "b1", "b2"] as const;
    const INT_VARS = ["n0", "n1", "n2"] as const;
    const OPT_VARS = ["o0", "o1"] as const;
    const MAP_VARS = ["m0"] as const;
    const ALL_VARS = [...BOOL_VARS, ...INT_VARS, ...OPT_VARS, ...MAP_VARS] as const;

    function pick<T>(rng: () => number, items: readonly T[]): T {
      return items[Math.floor(rng() * items.length)]!;
    }

    function genIntExpr(rng: () => number, depth: number): string {
      if (depth <= 0) {
        return rng() < 0.5 ? String(Math.floor(rng() * 7) - 3) : pick(rng, INT_VARS);
      }
      const choice = Math.floor(rng() * 5);
      switch (choice) {
        case 0:
          return `(+ ${genIntExpr(rng, depth - 1)} ${genIntExpr(rng, depth - 1)})`;
        case 1:
          return `(- ${genIntExpr(rng, depth - 1)} ${genIntExpr(rng, depth - 1)})`;
        case 2:
          return `(if ${genBoolExpr(rng, depth - 1)} ${genIntExpr(rng, depth - 1)} ${genIntExpr(rng, depth - 1)})`;
        case 3:
          return `(let [tmp ${genIntExpr(rng, depth - 1)}] (+ tmp ${genIntExpr(rng, depth - 1)}))`;
        default:
          return `(match ${pick(rng, OPT_VARS)} None 0 (Some v) (+ v 1))`;
      }
    }

    function genBoolExpr(rng: () => number, depth: number): string {
      if (depth <= 0) {
        const leafChoice = Math.floor(rng() * 5);
        switch (leafChoice) {
          case 0:
            return rng() < 0.5 ? "true" : "false";
          case 1:
            return pick(rng, BOOL_VARS);
          case 2:
            return `(= ${pick(rng, OPT_VARS)} None)`;
          case 3:
            return `(nil? (get ${pick(rng, MAP_VARS)} :k))`;
          default:
            return `(< ${pick(rng, INT_VARS)} ${Math.floor(rng() * 5) - 2})`;
        }
      }
      const choice = Math.floor(rng() * 10);
      switch (choice) {
        case 0:
          return `(and ${genBoolExpr(rng, depth - 1)} ${genBoolExpr(rng, depth - 1)})`;
        case 1:
          return `(or ${genBoolExpr(rng, depth - 1)} ${genBoolExpr(rng, depth - 1)})`;
        case 2:
          return `(not ${genBoolExpr(rng, depth - 1)})`;
        case 3:
          return `(implies ${genBoolExpr(rng, depth - 1)} ${genBoolExpr(rng, depth - 1)})`;
        case 4:
          return `(if ${genBoolExpr(rng, depth - 1)} ${genBoolExpr(rng, depth - 1)} ${genBoolExpr(rng, depth - 1)})`;
        case 5: {
          const cmp = pick(rng, ["=", "!=", "<", "<=", ">", ">="] as const);
          return `(${cmp} ${genIntExpr(rng, depth - 1)} ${genIntExpr(rng, depth - 1)})`;
        }
        case 6:
          return `(cond ${genBoolExpr(rng, depth - 1)} ${genBoolExpr(rng, depth - 1)} :else ${genBoolExpr(rng, depth - 1)})`;
        case 7:
          return `(let [x ${genIntExpr(rng, depth - 1)} y ${genBoolExpr(rng, depth - 1)}] (if y (> x 0) ${genBoolExpr(rng, depth - 1)}))`;
        case 8:
          return `(match ${pick(rng, OPT_VARS)} None ${genBoolExpr(rng, depth - 1)} (Some v) (= v ${genIntExpr(rng, depth - 1)}))`;
        default:
          return `(and ${genBoolExpr(rng, depth - 1)} ${genBoolExpr(rng, depth - 1)} ${genBoolExpr(rng, depth - 1)})`;
      }
    }

    function genConcreteEnv(rng: () => number): Record<string, WorkflowValue> {
      const env: Record<string, WorkflowValue> = {};
      for (const b of BOOL_VARS) {
        env[b] = rng() < 0.5;
      }
      for (const n of INT_VARS) {
        env[n] = Math.floor(rng() * 9) - 4;
      }
      for (const o of OPT_VARS) {
        env[o] = rng() < 0.4 ? NONE : some(Math.floor(rng() * 7) - 3);
      }
      for (const m of MAP_VARS) {
        const r = rng();
        env[m] = r < 0.33 ? {} : r < 0.66 ? { k: null } : { k: Math.floor(rng() * 5) };
      }
      return env;
    }

    function splitPartialEnv(
      rng: () => number,
      full: Readonly<Record<string, WorkflowValue>>,
    ): { readonly partial: PartialEnv; readonly rest: Record<string, WorkflowValue> } {
      const knownPart: Record<string, WorkflowValue> = {};
      const rest: Record<string, WorkflowValue> = {};
      for (const key of ALL_VARS) {
        if (rng() < 0.5) {
          knownPart[key] = full[key]!;
        } else {
          rest[key] = full[key]!;
        }
      }
      return { partial: partialEnvFromRecord(knownPart), rest };
    }

    it("satisfies residualization equivalence and 3-valued judge soundness across 600 seeded cases", () => {
      const rng = mulberry32(0x5f3759df);
      let trueCount = 0;
      let falseCount = 0;
      let unknownCount = 0;

      for (let i = 0; i < 200; i++) {
        const src = genBoolExpr(rng, 2 + (i % 2));
        const expr = parseExpr(src);
        const baseFull = genConcreteEnv(rng);
        const { partial } = splitPartialEnv(rng, baseFull);

        const residual = residualize(expr, partial);
        const verdict = judge(expr, partial);

        if (isVerdictTrue(verdict)) trueCount++;
        else if (isVerdictFalse(verdict)) falseCount++;
        else unknownCount++;

        // Idempotence: re-residualizing under the same partialEnv yields the same verdict
        const verdict2 = judge(residual, partial);
        expect(verdict2._tag).toBe(verdict._tag);

        // Test 3 independent concrete completions of `partial` (600 total evaluations)
        for (let c = 0; c < 3; c++) {
          const completion = genConcreteEnv(rng);
          const fullEnv: Record<string, WorkflowValue> = {};
          const restEnv: Record<string, WorkflowValue> = {};

          for (const key of ALL_VARS) {
            const binding = lookupBinding(partial, key);
            if (binding._tag === "Known") {
              fullEnv[key] = binding.value;
            } else {
              fullEnv[key] = completion[key]!;
              restEnv[key] = completion[key]!;
            }
          }

          const fullOut = evalOutcome(expr, fullEnv);
          const residualOut = evalOutcome(residual, restEnv);

          expect(residualOut.ok).toBe(fullOut.ok);
          if (fullOut.ok && residualOut.ok) {
            expect(valuesEqual(residualOut.value, fullOut.value)).toBe(true);
          }

          // Soundness invariant of judge:
          if (isVerdictTrue(verdict)) {
            expect(fullOut.ok).toBe(true);
            if (fullOut.ok) expect(fullOut.value).toBe(true);
          } else if (isVerdictFalse(verdict)) {
            expect(fullOut.ok).toBe(true);
            if (fullOut.ok) expect(fullOut.value).toBe(false);
          }
        }
      }

      // Ensure our generator exercised all three verdict outcomes substantially.
      expect(trueCount).toBeGreaterThan(20);
      expect(falseCount).toBeGreaterThan(20);
      expect(unknownCount).toBeGreaterThan(20);
    });

    it("preserves soundness even when concrete completions include ill-typed or nil values", () => {
      const rng = mulberry32(0xcafebabe);
      const weirdValues: readonly WorkflowValue[] = [
        null,
        true,
        false,
        0,
        1,
        -2,
        "str",
        NONE,
        some(1),
        some(null),
        [],
        { k: 1 },
      ];

      for (let i = 0; i < 150; i++) {
        const src = genBoolExpr(rng, 2);
        const expr = parseExpr(src);

        // Pick a random partial subset of variables with arbitrary weird values
        const knownPart: Record<string, WorkflowValue> = {};
        for (const key of ALL_VARS) {
          if (rng() < 0.45) {
            knownPart[key] = pick(rng, weirdValues);
          }
        }
        const partial = partialEnvFromRecord(knownPart);
        const residual = residualize(expr, partial);
        const verdict = judge(expr, partial);

        for (let c = 0; c < 3; c++) {
          const fullEnv: Record<string, WorkflowValue> = {};
          const restEnv: Record<string, WorkflowValue> = {};
          for (const key of ALL_VARS) {
            if (Object.prototype.hasOwnProperty.call(knownPart, key)) {
              fullEnv[key] = knownPart[key]!;
            } else {
              const v = pick(rng, weirdValues);
              fullEnv[key] = v;
              restEnv[key] = v;
            }
          }

          const fullOut = evalOutcome(expr, fullEnv);
          const residualOut = evalOutcome(residual, restEnv);

          expect(residualOut.ok).toBe(fullOut.ok);
          if (fullOut.ok && residualOut.ok) {
            expect(valuesEqual(residualOut.value, fullOut.value)).toBe(true);
          }

          if (isVerdictTrue(verdict)) {
            expect(fullOut.ok).toBe(true);
            if (fullOut.ok) expect(fullOut.value).toBe(true);
          } else if (isVerdictFalse(verdict)) {
            expect(fullOut.ok).toBe(true);
            if (fullOut.ok) expect(fullOut.value).toBe(false);
          }
        }
      }
    });
  });
});
