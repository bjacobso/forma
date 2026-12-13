import { describe, expect, test } from "vitest";
import { bootstrapFromSources, elaborateProgram } from "../src/Descriptor.js";
import { applyRepairPlan, computeSourceDigest } from "../src/Diagnostic.js";

describe("hook diag/error validation, :slot/:index spans, and :repair/:repairs", () => {
  test("Task #1: unknown diag/error key (:repairr) and odd argument count fail cleanly with elaborate/validation-failed", () => {
    const prelude = bootstrapFromSources("", `
(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  :types {:name (Declares Move) :strength Int}
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error
         :code :dose/strength-cap
         :message "strength exceeds 5"
         :slot :strength
         :repairr {:title "Clamp to 5" :confidence :likely :new-text "5"})]
      []))
  :ir MoveIR
  {:kind "Move" :name name :strength strength})`);

    const result = elaborateProgram(`(move too-hard :strength 6)`, { prelude, sourceId: "moves.lisp" });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.code).toBe("elaborate/validation-failed");
    expect(result.diagnostics[0]!.code).not.toBe("internal/error");
    expect(result.diagnostics[0]!.message).toContain("diag/error: unknown key :repairr");

    const oddPrelude = bootstrapFromSources("", `
(type BoxIR {:kind "Box" :n Int})
(form (box n)
  :types {:n Int}
  :check (fn [{:keys [n]}]
    (if (< n 0) [(diag/error :message "bad" :slot)] []))
  :ir BoxIR
  {:kind "Box" :n n})`);

    const oddResult = elaborateProgram(`(box -1)`, { prelude: oddPrelude, sourceId: "box.lisp" });
    expect(oddResult.ok).toBe(false);
    expect(oddResult.diagnostics).toHaveLength(1);
    expect(oddResult.diagnostics[0]!.code).toBe("elaborate/validation-failed");
    expect(oddResult.diagnostics[0]!.message).toContain("even number");
  });

  test("Task #5: :slot :rung :index 1 highlights only (rung c 3 3 8 :reps) and falls back when out of range", () => {
    const prelude = bootstrapFromSources("", `
(type RungIR {:kind "Rung" :label Symbol :level Int :sets Int :reps Int :unit Keyword})
(type rung RungIR)
(form (rung label level sets reps unit)
  :types {:label Symbol :level Int :sets Int :reps Int :unit Keyword}
  :ir RungIR
  {:kind "Rung" :label label :level level :sets sets :reps reps :unit unit})
(type LadderIR {:kind "Ladder" :name Symbol :rung (List RungIR)})
(form (ladder name rung ...)
  :types {:name (Declares Ladder) :rung (List rung)}
  :check (fn [{:keys [rung]}]
    (if (and (>= (count rung) 2) (> (- (get (nth rung 1) :level) (get (nth rung 0) :level)) 1))
      [(diag/error
         :code :dose/skipped-rung
         :message "rung 1 skipped level 2"
         :slot :rung
         :index 1)]
      (if (= (count rung) 1)
        [(diag/error
           :code :dose/out-of-range-index
           :message "out of range index falls back"
           :slot :rung
           :index 99)]
        [])))
  :ir LadderIR
  {:kind "Ladder" :name name :rung rung})`);

    const source = `(ladder pullup\n  (rung a 1 3 8 :reps)\n  (rung c 3 3 8 :reps))`;
    const result = elaborateProgram(source, { prelude, sourceId: "ladder.lisp" });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);

    const diag = result.diagnostics[0]!;
    expect(diag.code).toBe("dose/skipped-rung");
    expect(source.slice(diag.span!.startOffset, diag.span!.endOffset)).toBe("(rung c 3 3 8 :reps)");

    const fallbackSource = `(ladder single (rung a 1 3 8 :reps))`;
    const fallbackResult = elaborateProgram(fallbackSource, { prelude, sourceId: "ladder.lisp" });
    expect(fallbackResult.ok).toBe(false);
    expect(fallbackResult.diagnostics).toHaveLength(1);
    expect(
      fallbackSource.slice(
        fallbackResult.diagnostics[0]!.span!.startOffset,
        fallbackResult.diagnostics[0]!.span!.endOffset,
      ),
    ).toBe(fallbackSource);
  });

  test("Task #6: (move too-hard :strength 6) produces fix[] and repairs[] with id, title, confidence, sourceDigest, and span on 6", () => {
    const prelude = bootstrapFromSources("", `
(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  :types {:name (Declares Move) :strength Int}
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error
         :code :dose/strength-cap
         :message "strength must be at most 5"
         :slot :strength
         :repair {:title "Clamp strength to 5"
                  :confidence :likely
                  :new-text "5"})]
      []))
  :ir MoveIR
  {:kind "Move" :name name :strength strength})`);

    const source = `(move too-hard :strength 6)`;
    const result = elaborateProgram(source, { prelude, sourceId: "moves.lisp" });
    expect(result.ok).toBe(false);
    expect(result.declarations).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);

    const diag = result.diagnostics[0]!;
    const sixOffset = source.indexOf("6");
    expect(diag.code).toBe("dose/strength-cap");
    expect(source.slice(diag.span!.startOffset, diag.span!.endOffset)).toBe("6");

    expect(diag.fix).toEqual([
      {
        span: expect.objectContaining({
          sourceId: "moves.lisp",
          startOffset: sixOffset,
          endOffset: sixOffset + 1,
        }),
        newText: "5",
      },
    ]);

    expect(diag.repairs).toEqual([
      {
        id: "dose/strength-cap:clamp-strength-to-5",
        title: "Clamp strength to 5",
        confidence: "likely",
        sourceDigest: computeSourceDigest(source),
        edits: [
          {
            span: expect.objectContaining({
              sourceId: "moves.lisp",
              startOffset: sixOffset,
              endOffset: sixOffset + 1,
            }),
            newText: "5",
          },
        ],
      },
    ]);

    const applied = applyRepairPlan(source, diag.repairs![0]!, "moves.lisp");
    expect(applied).toEqual({ ok: true, source: `(move too-hard :strength 5)` });
    if (applied.ok) {
      expect(elaborateProgram(applied.source, { prelude, sourceId: "moves.lisp" }).ok).toBe(true);
    }
  });

  test("Task #6: :repairs supports multiple plans including renumber (likely) and :insert-before (speculative)", () => {
    const prelude = bootstrapFromSources("", `
(type RungIR {:kind "Rung" :label Symbol :level Int :sets Int :reps Int :unit Keyword})
(type rung RungIR)
(form (rung label level sets reps unit)
  :types {:label Symbol :level Int :sets Int :reps Int :unit Keyword}
  :ir RungIR
  {:kind "Rung" :label label :level level :sets sets :reps reps :unit unit})
(type LadderIR {:kind "Ladder" :name Symbol :rung (List RungIR)})
(form (ladder name rung ...)
  :types {:name (Declares Ladder) :rung (List rung)}
  :check (fn [{:keys [rung]}]
    (if (and (>= (count rung) 2) (> (- (get (nth rung 1) :level) (get (nth rung 0) :level)) 1))
      [(diag/error
         :code :dose/skipped-rung
         :message "rung 1 skipped level 2"
         :slot :rung
         :index 1
         :repairs [{:id "dose/skipped-rung:renumber"
                    :title "Renumber rung to level 2"
                    :confidence :likely
                    :new-text "(rung c 2 3 8 :reps)"}
                   {:title "Insert missing level 2 rung"
                    :confidence :speculative
                    :edit {:insert-before {:slot :rung :index 1}
                           :new-text "(rung b 2 3 8 :reps) "}}])]
      []))
  :ir LadderIR
  {:kind "Ladder" :name name :rung rung})`);

    const source = `(ladder pullup (rung a 1 3 8 :reps) (rung c 3 3 8 :reps))`;
    const result = elaborateProgram(source, { prelude, sourceId: "ladder.lisp" });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);

    const diag = result.diagnostics[0]!;
    const rung1Start = source.indexOf("(rung c 3 3 8 :reps)");
    const rung1End = rung1Start + "(rung c 3 3 8 :reps)".length;

    expect(diag.repairs).toHaveLength(2);
    expect(diag.repairs![0]).toMatchObject({
      id: "dose/skipped-rung:renumber",
      title: "Renumber rung to level 2",
      confidence: "likely",
      sourceDigest: computeSourceDigest(source),
      edits: [
        {
          span: expect.objectContaining({
            sourceId: "ladder.lisp",
            startOffset: rung1Start,
            endOffset: rung1End,
          }),
          newText: "(rung c 2 3 8 :reps)",
        },
      ],
    });
    expect(diag.repairs![1]).toMatchObject({
      id: "dose/skipped-rung:insert-missing-level-2-rung",
      title: "Insert missing level 2 rung",
      confidence: "speculative",
      sourceDigest: computeSourceDigest(source),
      edits: [
        {
          span: expect.objectContaining({
            sourceId: "ladder.lisp",
            startOffset: rung1Start,
            endOffset: rung1Start,
          }),
          newText: "(rung b 2 3 8 :reps) ",
        },
      ],
    });

    // First repair is mirrored into fix[]
    expect(diag.fix).toEqual(diag.repairs![0]!.edits);

    const appliedRenumber = applyRepairPlan(source, diag.repairs![0]!, "ladder.lisp");
    expect(appliedRenumber).toEqual({
      ok: true,
      source: `(ladder pullup (rung a 1 3 8 :reps) (rung c 2 3 8 :reps))`,
    });
    if (appliedRenumber.ok) {
      expect(elaborateProgram(appliedRenumber.source, { prelude, sourceId: "ladder.lisp" }).ok).toBe(true);
    }

    const appliedInsert = applyRepairPlan(source, diag.repairs![1]!, "ladder.lisp");
    expect(appliedInsert).toEqual({
      ok: true,
      source: `(ladder pullup (rung a 1 3 8 :reps) (rung b 2 3 8 :reps) (rung c 3 3 8 :reps))`,
    });
    if (appliedInsert.ok) {
      expect(elaborateProgram(appliedInsert.source, { prelude, sourceId: "ladder.lisp" }).ok).toBe(true);
    }
  });

  test("Task #6: bad :confidence and unparseable :new-text produce elaborate/validation-failed, never internal/error", () => {
    const badConfidencePrelude = bootstrapFromSources("", `
(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  :types {:name (Declares Move) :strength Int}
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error
         :code :dose/strength-cap
         :message "strength exceeds 5"
         :slot :strength
         :repair {:title "Clamp to 5" :confidence :guaranteed :new-text "5"})]
      []))
  :ir MoveIR
  {:kind "Move" :name name :strength strength})`);

    const badConfidence = elaborateProgram(`(move too-hard :strength 6)`, {
      prelude: badConfidencePrelude,
      sourceId: "moves.lisp",
    });
    expect(badConfidence.ok).toBe(false);
    expect(badConfidence.diagnostics).toHaveLength(1);
    expect(badConfidence.diagnostics[0]!.code).toBe("elaborate/validation-failed");
    expect(badConfidence.diagnostics[0]!.code).not.toBe("internal/error");
    expect(badConfidence.diagnostics[0]!.message).toContain(":confidence");

    const badSyntaxPrelude = bootstrapFromSources("", `
(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  :types {:name (Declares Move) :strength Int}
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error
         :code :dose/strength-cap
         :message "strength exceeds 5"
         :slot :strength
         :repair {:title "Broken syntax" :confidence :likely :new-text "(unclosed"})]
      []))
  :ir MoveIR
  {:kind "Move" :name name :strength strength})`);

    const badSyntax = elaborateProgram(`(move too-hard :strength 6)`, {
      prelude: badSyntaxPrelude,
      sourceId: "moves.lisp",
    });
    expect(badSyntax.ok).toBe(false);
    expect(badSyntax.diagnostics).toHaveLength(1);
    expect(badSyntax.diagnostics[0]!.code).toBe("elaborate/validation-failed");
    expect(badSyntax.diagnostics[0]!.code).not.toBe("internal/error");
    expect(badSyntax.diagnostics[0]!.message).toContain(":new-text");
  });
});
