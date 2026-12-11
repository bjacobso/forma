import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { Builtins, Evaluator, Reader, Type, VM } from "../src/index.js";
import { Env } from "../src/Env.js";
import { buildVMGlobals } from "../src/evaluator/vm-bridge.js";

const builtins = Builtins.defaultBuiltins;
const prelude = Evaluator.makePreludeLayer(builtins);

async function typecheck(source: string) {
  const res = await Effect.runPromise(Type.inferSource(source));
  return { type: Type.showType(res.type), diagnostics: res.diagnostics };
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

const ORDER_STATE_MACHINE = `
(type Draft (Tagged Draft))
(type Paid (Tagged Paid))
(type Shipped (Tagged Shipped))

(type (Order s)
  (Tagged
    (DraftOrder {:id Int :total Int} :returns (Order Draft))
    (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))
    (ShippedOrder {:id Int :receipt String :tracking String} :returns (Order Shipped))))

(type (Action from to)
  (Tagged
    (AddItem Int :returns (Action Draft Draft))
    (Pay String :returns (Action Draft Paid))
    (Ship String :returns (Action Paid Shipped))))

(: add-item (-> (Order Draft) Int (Order Draft)))
(define add-item [order amount]
  (match order
    (DraftOrder d) (DraftOrder {:id d.id :total (+ d.total amount)})))

(: pay (-> (Order Draft) String (Order Paid)))
(define pay [order receipt]
  (match order
    (DraftOrder d) (PaidOrder {:id d.id :total d.total :receipt receipt})))

(: ship (-> (Order Paid) String (Order Shipped)))
(define ship [order tracking]
  (match order
    (PaidOrder p) (ShippedOrder {:id p.id :receipt p.receipt :tracking tracking})))

(: order-id (-> (Order s) Int))
(define order-id [order]
  (match order
    (DraftOrder d) d.id
    (PaidOrder p) p.id
    (ShippedOrder s) s.id))

(: apply (-> (Order from) (Action from to) (Order to)))
(define apply [order action]
  (match action
    (AddItem amount) (add-item order amount)
    (Pay receipt) (pay order receipt)
    (Ship tracking) (ship order tracking)))
`;

describe("Native GADTs and Existential Types", () => {
  test("Order + Action + apply + order-id + fulfill pipeline typechecks and evaluates (evaluator + VM)", async () => {
    const source = `
      ${ORDER_STATE_MACHINE}
      (: fulfill (-> (Order Draft) (Order Shipped)))
      (define fulfill [o]
        (let [o1 (apply o (AddItem 50))
              o2 (apply o1 (Pay "rcpt_42"))]
          (apply o2 (Ship "1Z999"))))

      (fulfill (DraftOrder {:id 1 :total 0}))
    `;

    const checked = await typecheck(source);
    expect(checked.diagnostics).toEqual([]);
    expect(checked.type).toBe("Order<Shipped>");

    const expected = new Map<string, unknown>([
      [":_tag", "ShippedOrder"],
      [":id", 1],
      [":receipt", "rcpt_42"],
      [":tracking", "1Z999"],
    ]);
    expect(await evalTree(source)).toEqual(expected);
    expect(evalVM(source)).toEqual(expected);
  });

  test("Order pipeline accumulates total across AddItem steps", async () => {
    const source = `
      ${ORDER_STATE_MACHINE}
      (let [o0 (DraftOrder {:id 7 :total 10})
            o1 (apply o0 (AddItem 25))
            o2 (apply o1 (AddItem 15))]
        (apply o2 (Pay "rcpt_7")))
    `;
    const checked = await typecheck(source);
    expect(checked.diagnostics).toEqual([]);
    expect(checked.type).toBe("Order<Paid>");

    const expected = new Map<string, unknown>([
      [":_tag", "PaidOrder"],
      [":id", 7],
      [":total", 50],
      [":receipt", "rcpt_7"],
    ]);
    expect(await evalTree(source)).toEqual(expected);
    expect(evalVM(source)).toEqual(expected);
  });

  test("rejects invalid state transitions at compile time", async () => {
    const shipDraft = `
      ${ORDER_STATE_MACHINE}
      (apply (DraftOrder {:id 1 :total 0}) (Ship "1Z999"))
    `;
    await expect(typecheck(shipDraft)).rejects.toThrow();

    const addItemPaid = `
      ${ORDER_STATE_MACHINE}
      (apply (PaidOrder {:id 1 :total 50 :receipt "r"}) (AddItem 10))
    `;
    await expect(typecheck(addItemPaid)).rejects.toThrow();
  });

  test("prunes uninhabited arms in exhaustiveness check while catching missing arms on polymorphic scrutinee", async () => {
    // add-item, pay, ship each match only their 1 inhabited constructor -> zero diagnostics
    const valid = `
      ${ORDER_STATE_MACHINE}
      (order-id (DraftOrder {:id 9 :total 0}))
    `;
    const checked = await typecheck(valid);
    expect(checked.diagnostics).toEqual([]);
    expect(checked.type).toBe("Int");
    expect(await evalTree(valid)).toBe(9);
    expect(evalVM(valid)).toBe(9);

    // Polymorphic order-id omitting ShippedOrder must report non-exhaustive match
    const missingArm = `
      (type Draft (Tagged Draft))
      (type Paid (Tagged Paid))
      (type Shipped (Tagged Shipped))

      (type (Order s)
        (Tagged
          (DraftOrder {:id Int :total Int} :returns (Order Draft))
          (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))
          (ShippedOrder {:id Int :receipt String :tracking String} :returns (Order Shipped))))

      (: incomplete-id (-> (Order s) Int))
      (define incomplete-id [order]
        (match order
          (DraftOrder d) d.id
          (PaidOrder p) p.id))
    `;
    const bad = await typecheck(missingArm);
    expect(
      bad.diagnostics.some(
        (d) => d.severity === "error" && d.message.includes("ShippedOrder"),
      ),
    ).toBe(true);
  });

  test("existential SomeOrder heterogeneous list typechecks and evaluates (evaluator + VM)", async () => {
    const source = `
      ${ORDER_STATE_MACHINE}
      (type SomeOrder
        (Tagged
          (PackOrder (Order s) :returns SomeOrder)))

      (: packed-id (-> SomeOrder Int))
      (define packed-id [item]
        (match item
          (PackOrder o) (order-id o)))

      (map packed-id
        [(PackOrder (DraftOrder {:id 1 :total 0}))
         (PackOrder (PaidOrder {:id 2 :total 40 :receipt "r"}))
         (PackOrder (ShippedOrder {:id 3 :receipt "r" :tracking "1Z"}))])
    `;

    const checked = await typecheck(source);
    expect(checked.diagnostics).toEqual([]);
    expect(checked.type).toBe("List<Int>");
    expect(await evalTree(source)).toEqual([1, 2, 3]);
    expect(evalVM(source)).toEqual([1, 2, 3]);
  });

  test("rejects existential skolem escape in unannotated and annotated functions", async () => {
    const preludeTypes = `
      (type Draft (Tagged Draft))
      (type Paid (Tagged Paid))
      (type (Order s)
        (Tagged
          (DraftOrder {:id Int :total Int} :returns (Order Draft))
          (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))))
      (type SomeOrder
        (Tagged
          (PackOrder (Order s) :returns SomeOrder)))
    `;

    // Unannotated escape: returning the unpacked existential directly
    const unannotatedEscape = `
      ${preludeTypes}
      (define bad-unpack [item]
        (match item
          (PackOrder o) o))
    `;
    await expect(typecheck(unannotatedEscape)).rejects.toThrow(/escapes/i);

    // Annotated escape to concrete index
    const concreteEscape = `
      ${preludeTypes}
      (: bad-concrete (-> SomeOrder (Order Draft)))
      (define bad-concrete [item]
        (match item
          (PackOrder o) o))
    `;
    await expect(typecheck(concreteEscape)).rejects.toThrow();

    // Annotated escape to caller-chosen universally quantified index
    const polyEscape = `
      ${preludeTypes}
      (: bad-poly (-> SomeOrder (Order a)))
      (define bad-poly [item]
        (match item
          (PackOrder o) o))
    `;
    await expect(typecheck(polyEscape)).rejects.toThrow();
  });

  test("typed AST GADT Expr a with polymorphic recursive eval-expr (evaluator + VM)", async () => {
    const exprDefs = `
      (type (Expr a)
        (Tagged
          (LitInt Int :returns (Expr Int))
          (LitBool Bool :returns (Expr Bool))
          (Add (Expr Int) (Expr Int) :returns (Expr Int))
          (Eq (Expr Int) (Expr Int) :returns (Expr Bool))
          (If (Expr Bool) (Expr a) (Expr a) :returns (Expr a))))

      (: eval-expr (-> (Expr a) a))
      (define eval-expr [e]
        (match e
          (LitInt n) n
          (LitBool b) b
          (Add x y) (+ (eval-expr x) (eval-expr y))
          (Eq x y) (= (eval-expr x) (eval-expr y))
          (If c t f) (if (eval-expr c) (eval-expr t) (eval-expr f))))
    `;

    const program = `
      ${exprDefs}
      (eval-expr
        (If (Eq (Add (LitInt 2) (LitInt 3)) (LitInt 5))
            (Add (LitInt 40) (LitInt 2))
            (LitInt 0)))
    `;
    const checked = await typecheck(program);
    expect(checked.diagnostics).toEqual([]);
    expect(checked.type).toBe("Int");
    expect(await evalTree(program)).toBe(42);
    expect(evalVM(program)).toBe(42);

    const boolProgram = `
      ${exprDefs}
      (eval-expr (Eq (LitInt 1) (LitInt 2)))
    `;
    const checkedBool = await typecheck(boolProgram);
    expect(checkedBool.diagnostics).toEqual([]);
    expect(checkedBool.type).toBe("Bool");
    expect(await evalTree(boolProgram)).toBe(false);
    expect(evalVM(boolProgram)).toBe(false);

    // Ill-typed AST rejected at compile time
    const illTyped = `
      ${exprDefs}
      (Add (LitInt 1) (LitBool true))
    `;
    await expect(typecheck(illTyped)).rejects.toThrow();
  });

  test("does not leak local GADT equalities between sibling arms or outside match", async () => {
    // Sibling arm leak: Ship arm tries to call add-item (which requires Order Draft)
    const siblingLeak = `
      ${ORDER_STATE_MACHINE}
      (: bad-apply (-> (Order from) (Action from to) (Order to)))
      (define bad-apply [order action]
        (match action
          (AddItem amount) (add-item order amount)
          (Pay receipt) (pay order receipt)
          (Ship tracking) (add-item order 10)))
    `;
    await expect(typecheck(siblingLeak)).rejects.toThrow();

    // Escape outside match: using order as Order Draft after match on action
    const outsideLeak = `
      ${ORDER_STATE_MACHINE}
      (: bad-after-match (-> (Order from) (Action from to) (Order Draft)))
      (define bad-after-match [order action]
        (do
          (match action
            (AddItem amount) 1
            (Pay receipt) 2
            (Ship tracking) 3)
          (add-item order 1)))
    `;
    await expect(typecheck(outsideLeak)).rejects.toThrow();
  });

  test("nullary GADT constructors and length-indexed Vec with uninhabited Empty pruning", async () => {
    const source = `
      (type Zero (Tagged Zero))
      (type (Succ n) (Tagged (MkSucc n)))

      (type (Vec n a)
        (Tagged
          (Empty :returns (Vec Zero a))
          (Cons a (Vec n a) :returns (Vec (Succ n) a))))

      (: safe-head (-> (Vec (Succ n) a) a))
      (define safe-head [v]
        (match v
          (Cons x xs) x))

      (safe-head (Cons 42 (Cons 7 Empty)))
    `;
    const checked = await typecheck(source);
    expect(checked.diagnostics).toEqual([]);
    expect(checked.type).toBe("Int");
    expect(await evalTree(source)).toBe(42);
    expect(evalVM(source)).toBe(42);

    // Passing Empty to safe-head is rejected at compile time
    const badHead = `
      (type Zero (Tagged Zero))
      (type (Succ n) (Tagged (MkSucc n)))
      (type (Vec n a)
        (Tagged
          (Empty :returns (Vec Zero a))
          (Cons a (Vec n a) :returns (Vec (Succ n) a))))
      (: safe-head (-> (Vec (Succ n) a) a))
      (define safe-head [v]
        (match v
          (Cons x xs) x))
      (safe-head Empty)
    `;
    await expect(typecheck(badHead)).rejects.toThrow();
  });

  test("supports record destructuring patterns and unannotated GADT functions", async () => {
    const source = `
      (type Draft (Tagged Draft))
      (type Paid (Tagged Paid))
      (type (Order s)
        (Tagged
          (DraftOrder {:id Int :total Int} :returns (Order Draft))
          (PaidOrder {:id Int :total Int :receipt String} :returns (Order Paid))))

      (define unannotated-id [order]
        (match order
          (DraftOrder {:id id}) id
          (PaidOrder {:id id}) id))

      [(unannotated-id (DraftOrder {:id 10 :total 0}))
       (unannotated-id (PaidOrder {:id 20 :total 5 :receipt "r"}))]
    `;
    const checked = await typecheck(source);
    expect(checked.diagnostics).toEqual([]);
    expect(checked.type).toBe("List<Int>");
    expect(await evalTree(source)).toEqual([10, 20]);
    expect(evalVM(source)).toEqual([10, 20]);
  });

  test("rejects GADT constructor whose return type does not construct the declared type", async () => {
    const badReturn = `
      (type Other (Tagged Other))
      (type (Box a)
        (Tagged
          (BadCon Int :returns Other)))
    `;
    await expect(typecheck(badReturn)).rejects.toThrow(/must return/i);
  });
});
