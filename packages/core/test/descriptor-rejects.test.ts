import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { checkPrelude } from "../src/Preludes.js";
import { DiagnosticCatalog } from "../src/Diagnostic.js";
import { parseFormDescriptors } from "../src/descriptor/parse-descriptor.js";

const dosePrelude = `(type MoveIR {:kind "Move" :name Symbol :strength Int})
(type RungIR {:kind "Rung" :move Symbol :level Int})
(type LadderIR {:kind "Ladder" :name Symbol :rungs (List RungIR)})

(define check-ladder-levels [rungs]
  (if (= (count rungs) 0)
    [{:code "dose/empty-ladder" :message "ladder must have at least one rung"}]
    (let [levels (map (fn [r] (get r :level)) rungs)]
      (if (not (= (first levels) 1))
        [{:code "dose/skipped-level" :message "ladder rungs must start at level 1"}]
        (let [step-bad
              (reduce
                (fn [acc lvl]
                  (if (get acc :bad)
                    acc
                    (if (= lvl (+ (get acc :prev) 1))
                      {:prev lvl :bad false}
                      {:prev lvl :bad true})))
                {:prev 1 :bad false}
                (rest levels))]
          (if (get step-bad :bad)
            [{:code "dose/skipped-level" :message "ladder rungs must increase by 1 without skipping levels"}]
            []))))))

(form (move name {:keys [strength]})
  "Declares a movement with a strength rating from 1 to 5."
  :examples [[(move pullup :strength 3)]]
  :rejects [
    ["(move x :strength 6)" :dose/difficulty-range]
    [(move x :strength 0) "dose/difficulty-range"]
    ["(move dup :strength 2)\n(move dup :strength 3)" :elaborate/duplicate-declaration]
  ]
  :types {:name (Declares Move) :strength Int}
  :ir MoveIR
  :check (fn [{:keys [strength]}]
    (if (or (< strength 1) (> strength 5))
      [{:code "dose/difficulty-range" :message "strength must be between 1 and 5"}]
      []))
  {:kind "Move" :name name :strength strength})

(form (rung move level)
  "A single rung in a progression ladder referencing a declared move."
  :examples [[(move pullup :strength 3) (ladder upper (rung pullup 1))]]
  :rejects [
    [[(move pullup :strength 2) (ladder upper (rung pullup 0))] :dose/rung-level-range]
    ["(ladder upper (rung ghost 1))" "elaborate/hole-type"]
  ]
  :types {:move (Refers Move) :level Int}
  :ir RungIR
  :check (fn [{:keys [level]}]
    (if (< level 1)
      [{:code "dose/rung-level-range" :message "rung level must be at least 1"}]
      []))
  {:kind "Rung" :move move :level level})

(form (ladder name rung ...)
  "Declares a progression ladder composed of consecutive rungs."
  :examples [[(move a :strength 1) (move b :strength 2) (ladder basic (rung a 1) (rung b 2))]]
  :rejects [
    [(ladder empty-l) "dose/empty-ladder"]
    ["(move a :strength 1)\n(ladder l (rung a 1) (rung a 3))" :dose/skipped-level]
  ]
  :types {:name (Declares Ladder) :rung (List rung)}
  :ir LadderIR
  :check (fn [{:keys [rung]}] (check-ladder-levels rung))
  {:kind "Ladder" :name name :rungs rung})`;

function makeDoseCatalog(): DiagnosticCatalog {
  const catalog = new DiagnosticCatalog();
  for (const [code, summary] of [
    ["dose/difficulty-range", "Move strength is outside 1..5."],
    ["dose/rung-level-range", "Rung level must be >= 1."],
    ["dose/empty-ladder", "Ladder has no rungs."],
    ["dose/skipped-level", "Ladder rungs skip a level."],
  ] as const) {
    catalog.register({
      code,
      summary,
      explanation: summary,
      stability: "unstable",
    });
  }
  return catalog;
}

describe("descriptor :rejects parsing and validation", () => {
  test("parseFormDescriptors parses :rejects with string, bare S-expr, and vector-of-forms sources plus string/keyword codes", () => {
    const src = `(__form-descriptor move
      (:doc "A move.")
      (:examples "(move a :strength 1)")
      (:rejects
        ["(move x :strength 6)" :dose/difficulty-range]
        [(move x :strength 0) "dose/difficulty-min"]
        [[(move a :strength 1) (ladder l (rung a 1) (rung a 3))] :dose/skipped-level]))`;
    const [descriptor] = Effect.runSync(parseFormDescriptors(src));
    expect(descriptor?.rejects).toEqual([
      { source: "(move x :strength 6)", expectedCode: "dose/difficulty-range" },
      { source: "(move x :strength 0)", expectedCode: "dose/difficulty-min" },
      { source: "(move a :strength 1)\n(ladder l (rung a 1) (rung a 3))", expectedCode: "dose/skipped-level" },
    ]);
  });

  test("checkPrelude validates dose prelude :examples and all 7 :rejects cases", () => {
    const result = checkPrelude([{ sourceId: "dose.lisp", source: dosePrelude }], {
      catalog: makeDoseCatalog(),
    });
    expect(result.ok, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
    expect(result.forms).toBe(3);
    expect(result.examples).toBe(3);
    expect(result.rejects).toBe(7);
  });

  test("checkPrelude emits prelude/reject-unexpected-pass when a :rejects entry succeeds", () => {
    const broken = dosePrelude.replace(
      '["(move x :strength 6)" :dose/difficulty-range]',
      '["(move x :strength 3)" :dose/difficulty-range]',
    );
    const result = checkPrelude([{ sourceId: "dose.lisp", source: broken }], {
      catalog: makeDoseCatalog(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "prelude/reject-unexpected-pass",
        severity: "error",
      }),
    );
    const diag = result.diagnostics.find((d) => d.code === "prelude/reject-unexpected-pass")!;
    expect(diag.message).toContain("move");
    expect(diag.message).toContain("dose/difficulty-range");
  });

  test("checkPrelude emits prelude/reject-wrong-code when a :rejects entry fails with a different code", () => {
    const broken = dosePrelude.replace(
      '["(move x :strength 6)" :dose/difficulty-range]',
      '["(move x :strength 6)" :dose/wrong-expected-code]',
    );
    const result = checkPrelude([{ sourceId: "dose.lisp", source: broken }], {
      catalog: makeDoseCatalog(),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "prelude/reject-wrong-code",
        severity: "error",
      }),
    );
    const diag = result.diagnostics.find((d) => d.code === "prelude/reject-wrong-code")!;
    expect(diag.message).toContain("dose/wrong-expected-code");
    expect(diag.message).toContain("dose/difficulty-range");
  });
});
