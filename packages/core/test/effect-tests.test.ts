import { describe, expect, test } from "vitest";
import { Mechanics } from "../src/index.js";

describe("Effect program tests (RFC 0015 Part 1)", () => {
  test("runs Effect tests under handle with is/is=/is-not=/is-subset and excludes tests from generated TS", async () => {
    const source = `
      (type User {:id String :name String})
      (error NotFound {:id String})

      (service Users
        (: find (-> String (Effect User [NotFound]))))

      (: load-name (-> String (Effect String [NotFound] [Users.find])))
      (define load-name [id]
        (let [user (Users.find id)]
          user.name))

      (test "finds user under mock handler"
        (let [name (handle (load-name "u-1")
                     (Users.find [uid] {:id uid :name "Ada"}))]
          (is (= name "Ada"))
          (is= name "Ada")
          (is-not= name "Bob")))

      (test "structural equality and subset assertions on records"
        (let [user (handle (Users.find "u-2")
                     (Users.find [uid] {:id uid :name "Grace"}))]
          (is= user {:id "u-2" :name "Grace"})
          (is-subset user {:name "Grace"})))

      (test "asserts declared failure with is-fail and inspects error fields"
        (let [err (is-fail NotFound
                    (handle (load-name "u-99")
                      (Users.find [uid] (fail (NotFound {:id uid})))))]
          (is= err.id "u-99")))
    `;

    const elaborated = Mechanics.elaborateEffectProgram(source, { sourceId: "users-test.lisp" });
    expect(elaborated.diagnostics).toEqual([]);
    expect(elaborated.ok).toBe(true);
    expect(Mechanics.listEffectTests(elaborated).map((t) => t.name)).toEqual([
      "finds user under mock handler",
      "structural equality and subset assertions on records",
      "asserts declared failure with is-fail and inspects error fields",
    ]);

    // Production TS codegen excludes test declarations.
    const generated = Mechanics.generateEffectProgram(source, { sourceId: "users-test.lisp" });
    expect(generated.ok).toBe(true);
    expect(generated.code).not.toContain("finds user under mock handler");

    for (const t of Mechanics.listEffectTests(elaborated)) {
      const exit = await Mechanics.runElaboratedEffectProgram(elaborated, { test: t.name });
      expect(exit.exit, `test "${t.name}": ${JSON.stringify(exit)}`).toBe("success");
    }
  });

  test("rejects Effect test with unsupplied service requirement at check time with author span", () => {
    const source = `(service Mailer
  (: send (-> String String (Effect Unit))))

(: notify (-> String (Effect Unit [] [Mailer.send])))
(define notify [email]
  (Mailer.send email "Hi"))

(test "forgot to handle Mailer"
  (notify "ada@example.com"))
`;

    const elaborated = Mechanics.elaborateEffectProgram(source, { sourceId: "missing-req.lisp" });
    expect(elaborated.ok).toBe(false);
    const reqDiag = elaborated.diagnostics.find((d) => d.code === "test/requirement");
    expect(reqDiag).toBeDefined();
    expect(reqDiag!.message).toContain("Mailer.send");
    expect(reqDiag!.span).toBeDefined();
    expect(reqDiag!.span!.startLine).toBe(9);
  });

  test("rejects Effect test with partial handle leaving another method unsupplied", () => {
    const source = `(service Users
  (: find (-> String (Effect String)))
  (: save (-> String (Effect Unit))))

(: rename (-> String (Effect String [] [Users.find Users.save])))
(define rename [id]
  (let [name (Users.find id)]
    (Users.save name)
    name))

(test "partial handle misses Users.save"
  (let [name (handle (rename "1")
               (Users.find [uid] uid))]
    (is= name "1")))
`;

    const elaborated = Mechanics.elaborateEffectProgram(source, { sourceId: "partial-req.lisp" });
    expect(elaborated.ok).toBe(false);
    const reqDiag = elaborated.diagnostics.find((d) => d.code === "test/requirement");
    expect(reqDiag).toBeDefined();
    expect(reqDiag!.message).toContain("Users.save");
  });

  test("rejects is-fail when the target effect cannot fail with that error", () => {
    const source = `(error NotFound {:id String})
(service Users
  (: find (-> String (Effect String))))

(test "impossible failure assertion"
  (is-fail NotFound
    (handle (Users.find "1")
      (Users.find [uid] uid))))
`;

    const elaborated = Mechanics.elaborateEffectProgram(source, { sourceId: "impossible-fail.lisp" });
    expect(elaborated.ok).toBe(false);
    expect(elaborated.diagnostics.some((d) => d.code === "typecheck/effect-set" && d.message.includes("NotFound"))).toBe(true);
  });

  test("rejects duplicate test names in one module", () => {
    const source = `(service Clock (: now (Effect Int)))
(test "same" (is= (handle Clock.now (Clock.now 1)) 1))
(test "same" (is= (handle Clock.now (Clock.now 2)) 2))
`;
    const elaborated = Mechanics.elaborateEffectProgram(source, { sourceId: "dup.lisp" });
    expect(elaborated.ok).toBe(false);
    expect(elaborated.diagnostics.some((d) => d.code === "test/duplicate-name")).toBe(true);
  });

  test("reports TestAssertion failure with span when is= or is-fail fails", async () => {
    const source = `(error Boom {:msg String})
(service Worker (: run (Effect Int [Boom])))

(test "wrong value"
  (let [n (handle Worker.run (Worker.run 1))]
    (is= n 2)))

(test "expected failure but succeeded"
  (is-fail Boom
    (handle Worker.run (Worker.run 42))))
`;

    const elaborated = Mechanics.elaborateEffectProgram(source, { sourceId: "failing.lisp" });
    expect(elaborated.ok).toBe(true);

    const eqExit = await Mechanics.runElaboratedEffectProgram(elaborated, { test: "wrong value" });
    expect(eqExit.exit).toBe("failure");
    if (eqExit.exit === "failure") {
      expect(eqExit.errors[0]).toMatchObject({
        _tag: "TestAssertion",
        message: "expected 2, actual 1",
      });
    }

    const failExit = await Mechanics.runElaboratedEffectProgram(elaborated, { test: "expected failure but succeeded" });
    expect(failExit.exit).toBe("failure");
    if (failExit.exit === "failure") {
      expect(failExit.errors[0]).toMatchObject({
        _tag: "TestAssertion",
        message: expect.stringContaining("expected failure Boom, got success 42"),
      });
    }
  });
});
