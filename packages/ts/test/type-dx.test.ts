import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { Engine, Session, Type } from "../src/index.js";

describe("type-name typo suggestions", () => {
  test("suggests closest builtin type for pure Forma type alias typos", async () => {
    await expect(
      Effect.runPromise(Type.inferSourceStr("(type User {:name Strin})")),
    ).rejects.toThrow(/Unknown type: Strin \(did you mean String\?\)/);
  });

  test("suggests closest user-defined type in pure Forma type definitions", async () => {
    await expect(
      Effect.runPromise(
        Type.inferSourceStr("(type User {:name String}) (type Post {:author Userr})"),
      ),
    ).rejects.toThrow(/Unknown type: Userr \(did you mean User\?\)/);
  });

  test("suggests closest type in pure Forma type annotations", async () => {
    await expect(
      Effect.runPromise(
        Type.inferSourceStr("(: greet (-> Strin String)) (define greet [x] x)"),
      ),
    ).rejects.toThrow(/Unknown type: Strin \(did you mean String\?\)/);
  });

  test("suggests closest type in ADT constructor fields", async () => {
    await expect(
      Effect.runPromise(Type.inferSourceStr("(type Shape (Tagged (Circle Floatt) (Square Int)))")),
    ).rejects.toThrow(/Unknown type: Floatt \(did you mean Float\?\)/);
  });

  test("suggests closest error type in fail and catch", async () => {
    await expect(
      Effect.runPromise(
        Type.inferSourceStr(`
          (error NotFound {:id String})
          (fail (NotFoundd {:id "1"}))
        `),
      ),
    ).rejects.toThrow(/Unknown error type NotFoundd \(did you mean NotFound\?\)/);

    await expect(
      Effect.runPromise(
        Type.inferSourceStr(`
          (error NotFound {:id String})
          (catch (fail (NotFound {:id "1"})) (NotFoundd _) (succeed "ok"))
        `),
      ),
    ).rejects.toThrow(/Unknown error type NotFoundd \(did you mean NotFound\?\)/);
  });

  test("suggests closest typeclass in instance declarations", async () => {
    await expect(
      Effect.runPromise(
        Type.inferSourceStr(`
          (typeclass (Show a) (: show (-> a String)))
          (instance (Showw Int) (define show [x] "int"))
        `),
      ),
    ).rejects.toThrow(/Unknown type class: Showw \(did you mean Show\?\)/);
  });
});

describe("polymorphic numeric functions stay consistent across REPL calls", () => {
  test("square reports the same polymorphic type on define and subsequent :type after (square 7)", () => {
    const session = Session.openSession({ id: "test-square" });

    const defCheck = Engine.checkReplSubmission(
      session,
      "repl-1",
      "(define (square x) (* x x))",
      {},
    );
    expect(defCheck.diagnostics).toEqual([]);
    session.scope = {
      ...session.scope,
      typeEnv: defCheck.typeEnv,
      inferenceState: defCheck.inferenceState,
    };

    // Call square with Int
    const intCall = Engine.checkReplSubmission(session, "repl-2", "(square 7)", {});
    expect(intCall.diagnostics).toEqual([]);
    expect(intCall.display).toBe("Int");
    session.scope = {
      ...session.scope,
      typeEnv: intCall.typeEnv,
      inferenceState: intCall.inferenceState,
    };

    // :type square must agree with definition type (polymorphic, not Int -> Int)
    expect(defCheck.display).toMatch(/^(t\d+) -> \1$/);
    const typeAfterInt = Engine.typecheck({
      session,
      sourceId: "repl-3",
      source: "square",
    });
    expect(typeAfterInt.diagnostics).toEqual([]);
    expect(typeAfterInt.display).toMatch(/^(t\d+) -> \1$/);
    expect(typeAfterInt.display).not.toBe("Int -> Int");

    // Calling square with Float still works
    const floatCall = Engine.checkReplSubmission(session, "repl-4", "(square 2.5)", {});
    expect(floatCall.diagnostics).toEqual([]);
    expect(floatCall.display).toBe("Float");

    // :type square still agrees after Float call
    const typeAfterFloat = Engine.typecheck({
      session,
      sourceId: "repl-5",
      source: "square",
    });
    expect(typeAfterFloat.diagnostics).toEqual([]);
    expect(typeAfterFloat.display).toMatch(/^(t\d+) -> \1$/);

    // Non-numeric input is still rejected
    const badCall = Engine.checkReplSubmission(session, "repl-6", '(square "bad")', {});
    expect(badCall.diagnostics.some(d => d.severity === "error")).toBe(true);
  });
});
