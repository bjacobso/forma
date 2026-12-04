import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { Builtins, Evaluator, Reader, Type, VM } from "../src/index.js";
import { Env } from "../src/Env.js";
import { buildVMGlobals } from "../src/evaluator/vm-bridge.js";
import { typeSyntaxErrors, unknownTypeReferences } from "../src/surface/type-syntax.js";

const builtins = Builtins.defaultBuiltins;
const prelude = Evaluator.makePreludeLayer(builtins);

async function typecheck(source: string) {
  const res = await Effect.runPromise(Type.inferSource(source));
  return { type: Type.showType(res.type), rawType: res.type, diagnostics: res.diagnostics };
}

async function typecheckFails(source: string): Promise<string> {
  const exit = await Effect.runPromiseExit(Type.inferSource(source));
  if (exit._tag === "Success") {
    const errors = exit.value.diagnostics.filter((d) => d.severity === "error");
    if (errors.length > 0) return errors.map((e) => e.message).join("\n");
    throw new Error(`Expected typecheck to fail, but succeeded with ${Type.showType(exit.value.type)}`);
  }
  return String(exit.cause);
}

async function evalTree(source: string) {
  return (
    await Effect.runPromise(
      Effect.provide(Evaluator.evaluate(source, { builtins, stepLimit: 100_000 }), prelude),
    )
  ).value;
}

function evalVM(source: string) {
  const expanded = Evaluator.expandKernelExprsSync(
    Reader.toSExprMany(Reader.parse(source).redTree),
    { builtins },
  ).expanded;
  const env = Env.empty();
  const compiled = VM.compileProgram(expanded, { builtins, env, normalized: true });
  const result = Effect.runSync(
    VM.runChunkWithStats(compiled.chunk, {
      builtins: compiled.builtinRegistry.toArray(builtins),
      builtinLookup: compiled.builtinRegistry.toMap(builtins),
      globals: buildVMGlobals(compiled.globals, env),
      strictGlobals: true,
      globalNames: Array.from({ length: compiled.globals.count }, (_, i) =>
        compiled.globals.nameAt(i),
      ),
      stepLimit: 100_000,
    }),
  );
  return result.value;
}

async function expectParity(source: string, expected: unknown) {
  const treeVal = await evalTree(source);
  const vmVal = evalVM(source);
  expect(treeVal).toEqual(expected);
  expect(vmVal).toEqual(expected);
}

describe("Open Polymorphic Variants", () => {
  describe("Surface syntax & structural creation", () => {
    test("creates structural variants without prior type declaration and infers open variant row", async () => {
      const r1 = await typecheck(`(variant :NotFound {:id "u1"})`);
      expect(r1.diagnostics).toEqual([]);
      expect(r1.rawType._tag).toBe("TVariant");
      expect(r1.type).toMatch(/^\(Variant \(NotFound \{:id String\}\) & r\d+\)$/);

      const r2 = await typecheck(`(variant :Ok)`);
      expect(r2.diagnostics).toEqual([]);
      expect(r2.rawType._tag).toBe("TVariant");
      expect(r2.type).toMatch(/^\(Variant Ok & r\d+\)$/);
    });

    test("accepts explicit closed and open Variant type annotations", async () => {
      const closed = await typecheck(`
        (: (variant :NotFound {:id "1"})
           (Variant (NotFound {:id String}) (Timeout String)))
      `);
      expect(closed.diagnostics).toEqual([]);
      expect(closed.type).toBe("(Variant (NotFound {:id String}) (Timeout String))");

      const open = await typecheck(`
        (: (variant :Ok)
           (Variant Ok (Err String) & e))
      `);
      expect(open.diagnostics).toEqual([]);
      expect(open.type).toMatch(/^\(Variant \(Err String\) Ok & r\d+\)$/);
    });

    test("validates Variant type syntax in surface/type-syntax.ts", () => {
      const parseOne = (src: string) => Reader.toSExprMany(Reader.parse(src).redTree)[0]!;

      expect(typeSyntaxErrors(parseOne(`(Variant (NotFound {:id String}) (Timeout String) & e)`))).toEqual([]);
      expect(typeSyntaxErrors(parseOne(`(Variant Ok (Err String))`))).toEqual([]);
      expect(typeSyntaxErrors(parseOne(`(Variant (NotFound {:id String}) (NotFound String))`))).toEqual([
        "Duplicate variant case NotFound",
      ]);
      expect(typeSyntaxErrors(parseOne(`(Variant (NotFound {:id String}) & BadTail)`))).toEqual([
        "An open Variant row requires a lowercase row variable after &",
      ]);
      expect(unknownTypeReferences(parseOne(`(Variant (NotFound {:id String}) Ok & e)`), () => false)).toEqual([]);
      expect(
        unknownTypeReferences(parseOne(`(Variant (NotFound UnknownPayload) & e)`), () => false).map((s) => s.name),
      ).toEqual(["UnknownPayload"]);
    });
  });

  describe("Row-polymorphic composition", () => {
    test("composes two independent open-variant functions into a unified variant row", async () => {
      const res = await typecheck(`
        (: find-user (-> String (Variant (NotFound {:id String}) (User {:name String}) & e)))
        (define find-user [id]
          (if (= id "0")
            (variant :NotFound {:id id})
            (variant :User {:name "Ada"})))

        (: fetch-remote (-> String (Variant (Timeout String) (User {:name String}) & e)))
        (define fetch-remote [id]
          (if (= id "slow")
            (variant :Timeout "500ms")
            (variant :User {:name "Grace"})))

        (define load-user [flag id]
          (if flag
            (find-user id)
            (fetch-remote id)))

        (load-user true "0")
      `);
      expect(res.diagnostics).toEqual([]);
      expect(res.type).toMatch(
        /^\(Variant \(NotFound \{:id String\}\) \(Timeout String\) \(User \{:name String\}\) & r\d+\)$/,
      );
    });

    test("composes unannotated open-variant producers automatically", async () => {
      const res = await typecheck(`
        (define (step-a ok)
          (if ok (variant :Ok) (variant :NotFound {:id "404"})))

        (define (step-b ok)
          (if ok (variant :Ok) (variant :Timeout "deadline")))

        (define (pipeline a b)
          (if a (step-a b) (step-b b)))

        (pipeline true false)
      `);
      expect(res.diagnostics).toEqual([]);
      expect(res.type).toMatch(
        /^\(Variant \(NotFound \{:id String\}\) Ok \(Timeout String\) & r\d+\)$/,
      );
    });

    test("supports covariant widening from a smaller closed variant to a larger closed variant", async () => {
      const res = await typecheck(`
        (: only-nf (Variant (NotFound {:id String})))
        (define only-nf (variant :NotFound {:id "1"}))

        (: process-err (-> (Variant (NotFound {:id String}) (Timeout String)) String))
        (define process-err [v]
          (match v
            (variant :NotFound r) r.id
            (variant :Timeout msg) msg))

        (process-err only-nf)
      `);
      expect(res.diagnostics).toEqual([]);
      expect(res.type).toBe("String");
    });
  });

  describe("Pattern matching & exhaustiveness", () => {
    test("accepts exhaustive match on closed variant with narrowed payloads", async () => {
      const res = await typecheck(`
        (: describe (-> (Variant (NotFound {:id String}) (Timeout String) Ok) String))
        (define describe [v]
          (match v
            (variant :NotFound {:id id}) id
            (variant :Timeout msg) msg
            (variant :Ok) "ok"))

        (describe (variant :NotFound {:id "abc"}))
      `);
      expect(res.diagnostics).toEqual([]);
      expect(res.type).toBe("String");
    });

    test("supports shorthand (:Tag pat) and (Tag pat) match patterns on variants", async () => {
      const res = await typecheck(`
        (: describe (-> (Variant (NotFound {:id String}) Ok) String))
        (define describe [v]
          (match v
            (:NotFound r) r.id
            (:Ok) "ok"))

        (describe (variant :Ok))
      `);
      expect(res.diagnostics).toEqual([]);
      expect(res.type).toBe("String");
    });

    test("rejects missing case on closed variant match", async () => {
      const msg = await typecheckFails(`
        (: describe (-> (Variant (NotFound {:id String}) (Timeout String)) String))
        (define describe [v]
          (match v
            (variant :NotFound r) r.id))
      `);
      expect(msg).toMatch(/Non-exhaustive match: missing variant case\(s\) Timeout/);
    });

    test("rejects open variant match without wildcard or residual binder", async () => {
      const msg = await typecheckFails(`
        (: describe (-> (Variant (NotFound {:id String}) & e) String))
        (define describe [v]
          (match v
            (variant :NotFound r) r.id))
      `);
      expect(msg).toMatch(/Non-exhaustive match on open variant/);
    });

    test("accepts open variant match with wildcard _", async () => {
      const res = await typecheck(`
        (: describe (-> (Variant (NotFound {:id String}) & e) String))
        (define describe [v]
          (match v
            (variant :NotFound r) r.id
            _ "other"))

        (describe (variant :Timeout "slow"))
      `);
      expect(res.diagnostics).toEqual([]);
      expect(res.type).toBe("String");
    });

    test("narrows residual variant type in catch-all variable arm", async () => {
      const res = await typecheck(`
        (: handle-timeout (-> (Variant (Timeout String)) String))
        (define handle-timeout [v]
          (match v
            (variant :Timeout msg) msg))

        (: handle-all (-> (Variant (NotFound {:id String}) (Timeout String)) String))
        (define handle-all [v]
          (match v
            (variant :NotFound r) r.id
            other (handle-timeout other)))

        (handle-all (variant :Timeout "5s"))
      `);
      expect(res.diagnostics).toEqual([]);
      expect(res.type).toBe("String");
    });

    test("infers closed variant parameter from unannotated exhaustive match and rejects unknown cases", async () => {
      const ok = await typecheck(`
        (define process-err [v]
          (match v
            (variant :NotFound r) r.id
            (variant :Timeout msg) msg))

        (process-err (variant :NotFound {:id "42"}))
      `);
      expect(ok.diagnostics).toEqual([]);
      expect(ok.type).toBe("String");

      const bad = await typecheckFails(`
        (define process-err [v]
          (match v
            (variant :NotFound r) r.id
            (variant :Timeout msg) msg))

        (process-err (variant :Unexpected 123))
      `);
      expect(bad).toMatch(/Closed variant does not accept case|Expected/i);
    });
  });

  describe("Payload type mismatch rejection", () => {
    test("rejects payload type mismatch on ascribed variant", async () => {
      const msg = await typecheckFails(`
        (: (variant :NotFound {:id 42})
           (Variant (NotFound {:id String})))
      `);
      expect(msg).toMatch(/Expected String, found Int|Expected .*String.*found .*Int/i);
    });

    test("rejects incompatible payloads for the same tag across branches", async () => {
      const msg = await typecheckFails(`
        (if true
          (variant :Err 404)
          (variant :Err "not found"))
      `);
      expect(msg).toMatch(/Expected|mismatch/i);
    });

    test("rejects matching a payload-carrying variant with a nullary pattern", async () => {
      const msg = await typecheckFails(`
        (: f (-> (Variant (NotFound {:id String})) String))
        (define f [v]
          (match v
            (variant :NotFound) "nope"))
      `);
      expect(msg).toMatch(/Expected .*Unit|Expected \{:id String\}, found Unit/i);
    });

    test("rejects matching an unknown case on a closed variant", async () => {
      const msg = await typecheckFails(`
        (: f (-> (Variant (NotFound {:id String})) String))
        (define f [v]
          (match v
            (variant :NotFound r) r.id
            (variant :Bogus x) x))
      `);
      expect(msg).toMatch(/Variant does not contain case Bogus/);
    });
  });

  describe("Evaluator + VM parity", () => {
    test("evaluates structural variant creation and matching identically in tree evaluator and VM", async () => {
      const program = `
        (define (find-user id)
          (if (= id "0")
            (variant :NotFound {:id id})
            (variant :User {:name "Ada"})))

        (define (fetch-remote id)
          (if (= id "slow")
            (variant :Timeout "500ms")
            (variant :Ok)))

        (define (describe v)
          (match v
            (variant :NotFound {:id id}) (str "missing:" id)
            (variant :User {:name n}) (str "user:" n)
            (:Timeout ms) (str "timeout:" ms)
            (:Ok) "ok"
            _ "unknown"))

        [(describe (find-user "0"))
         (describe (find-user "1"))
         (describe (fetch-remote "slow"))
         (describe (fetch-remote "fast"))
         (describe (variant :Other 99))]
      `;

      await expectParity(program, [
        "missing:0",
        "user:Ada",
        "timeout:500ms",
        "ok",
        "unknown",
      ]);
    });

    test("evaluates row-polymorphic residual delegation identically in tree evaluator and VM", async () => {
      const program = `
        (define (handle-rest v)
          (match v
            (variant :Timeout msg) (str "t:" msg)
            (variant :Ok) "ok"))

        (define (handle-all v)
          (match v
            (variant :NotFound r) (str "nf:" r.id)
            other (handle-rest other)))

        [(handle-all (variant :NotFound {:id "7"}))
         (handle-all (variant :Timeout "2s"))
         (handle-all (variant :Ok))]
      `;

      await expectParity(program, ["nf:7", "t:2s", "ok"]);
    });
  });
});
