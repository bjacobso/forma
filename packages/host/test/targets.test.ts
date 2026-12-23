import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { JsonAbi } from "../src/json-abi.js";
import { TargetError } from "@forma-language/core/mechanics";
import { createTargetSession, emit } from "../src/cli/targets.js";

const root = resolve(import.meta.dirname, "../../..");
const stock = readFileSync(resolve(root, "examples/targets/stock.lisp"), "utf8");
const shift = resolve(root, "docs/snippets/home/shift.lisp");
const orders = resolve(root, "docs/snippets/effect/orders.lisp");

describe("target sessions", () => {
  it("checks before generation and reports unsupported declarations at the source", () => {
    expect(() => emit("(: bad Int) (define bad true)", "blood", "bad.lisp")).toThrow("bad.lisp:");
    expect(() => emit("(: f (-> (-> Int Int) Int)) (define f [g] (g 1))", "blood", "higher.lisp")).toThrow(/higher\.lisp:.*function/);
    // One report per declaration, each at the innermost unsupported expression.
    const gaps = `(: half (-> Float String))
(define half [x]
  (if (> x 0.0)
    (to-string x)
    "none"))
(: ok (-> Int Int))
(define ok [x] (+ x 1))
(: size (-> Float String))
(define size [s] (str "n" s))`;
    let error: unknown;
    try { emit(gaps, "blood", "gaps.lisp"); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(TargetError);
    expect((error as TargetError).diagnostics.map(d => [d.code, d.span?.startLine, d.span?.startColumn, d.message])).toEqual([
      ["target/unsupported", 4, 5, "Blood target: to-string needs a String, Int or Bool"],
      ["target/unsupported", 9, 18, "Blood target: str needs String, Int or Bool parts"],
    ]);
    expect((error as Error).message).toBe(
      "gaps.lisp:4:5: Blood target: to-string needs a String, Int or Bool\ngaps.lisp:9:18: Blood target: str needs String, Int or Bool parts");
    expect(emit(stock, "effect-ts")).toContain("Effect.Effect<boolean, Missing, Stock>");
    const blood = emit(stock, "blood");
    expect(blood).toContain("needs { Stock } fails { Missing }");
    expect(blood).toContain("Stock.available(id)?");
    expect(blood).toContain("layer Warehouse: Stock");
    const checkout = emit(readFileSync(orders, "utf8"), "blood");
    expect(checkout).toContain("pub total_cents: i64");
    // Build output carries no encoders. A run adds only those its observation needs.
    expect(checkout).not.toContain("forma_json");
    expect(checkout).toContain("Option<Order>");
    expect(checkout.match(/Payments\.charge\(/gu)).toHaveLength(3);
  });

  it("borrows reads, owns results and preserves string data", () => {
    const code = emit(`(type User {:name String})
      (: name (-> User String)) (define name [u] (get u :name))
      (: rename (-> User User)) (define rename [u] (assoc u :name "$x"))`, "blood");
    expect(code).toContain("u.name.clone()");
    expect(code).toContain('let forma_copy = u.clone(); forma_copy.name = "$$x"');
  });

  it("rechecks edits, keeps the last valid program and restores earlier revisions", async () => {
    const { submit } = createTargetSession(new JsonAbi(), "effect-ts");
    const query = "(payable-hours {:hours 8 :approved false})";
    await submit(`:load-file ${shift}`);
    expect(await submit(query)).toContain("=> 0");
    await submit(":target blood");
    expect(await submit(":blood")).toContain("pub fn payable_hours");
    expect(await submit(":ownership payable-hours")).toContain("shift: read borrow");
    expect(await submit("(define payable-hours [s] true)")).toContain("Not kept");
    await submit(":target forma");
    expect(await submit(query)).toContain("=> 0");
    await submit("(define payable-hours [s] (get s :hours))");
    expect(await submit(query)).toContain("=> 8");
    await submit(":undo");
    expect(await submit(query)).toContain("=> 0");
    await submit(":bind kept (payable-hours {:hours 8 :approved true})");
    await submit("(define payable-hours [s] 1)");
    await submit(":target effect-ts");
    expect(await submit("kept")).toContain("=> 8");
    await submit(':bind text "literal $name"');
    expect(await submit(":blood")).toContain('"literal $$name"');
    await submit(":reset");
    expect(await submit(":undo")).toContain("No previous");
  }, 15_000);

  it.skipIf(!process.env.FORMA_BLOOD)("checks generated native and VM observations against both JS paths", async ({ onTestFinished }) => {
    const { submit, close } = createTargetSession(new JsonAbi(), "blood");
    onTestFinished(close);
    await submit(`:effect ${stock}`);
    for (const [id, outcome] of [[1, "=> true"], [-1, "=> false"], [0, '"_tag":"Missing"']] as const) {
      const output = await submit(`:compare-targets (provide (can-ship ${id}) Warehouse)`);
      expect(output).toContain("blood VM (assertion)");
      expect(output).toContain(outcome);
    }
    await submit(":reset");
    await submit("(: identity-text (-> String String)) (define identity-text [s] s)");
    expect(await submit(':compare-targets (identity-text "$name")')).toContain('=> "$name"');
    await submit(":reset");
    await submit(`:load-file ${shift}`);
    expect(await submit(":compare-targets (payable-hours {:hours 8 :approved true})")).toContain("=> 8");
    await submit(":reset");
    await submit(`:effect
      (service Files (: open (-> Int (Effect Int))) (: close (-> Int (Effect Unit))))
      (: use-file (-> Int (Effect Int [] [Files])))
      (define use-file [i]
        (scoped (do! [file (acquire-release (Files.open i) (fn [h] (Files.close h)))]
          (succeed (+ file 1)))))
      (layer Live :provides Files
        (define open [id] (succeed id))
        (define close [id] (succeed nil)))`);
    expect(await submit(":blood")).toContain("defer Files.close(file)");
    expect(await submit(":compare-targets (provide (use-file 41) Live)")).toContain("=> 42");
    await submit(":reset");
    await submit(`:load-file ${orders}`);
    await submit(`:effect
      (: sample Order) (define sample {:id (OrderId "x") :status "pending" :total-cents 123})
      (layer TestOrders :provides Orders
        (define find [id] (succeed (Some sample)))
        (define save [order] (succeed nil)))
      (layer TestPayments :provides Payments (define charge [cents] (succeed "ok")))`);
    const purchase = await submit(':compare-targets (provide (provide (pay (OrderId "x")) TestOrders) TestPayments)');
    expect(purchase).toContain('"status":"paid"');
    expect(purchase).toContain('"total-cents":123');
    expect(await submit(":compare-targets sample")).toContain('"status":"pending"');
    await submit(':bind receipt (provide (provide (pay (OrderId "x")) TestOrders) TestPayments)');
    expect(await submit(":compare-targets receipt")).toContain('"status":"paid"');
    await submit(`(layer TestPayments :provides Payments
      (define charge [cents] (fail (PaymentDeclined {:reason "declined"}))))`);
    expect(await submit(':compare-targets (provide (provide (pay (OrderId "x")) TestOrders) TestPayments)'))
      .toContain('"PaymentDeclined"');
    expect(await submit(":compare-targets receipt")).toContain('"status":"paid"');
  }, 120_000);
});
