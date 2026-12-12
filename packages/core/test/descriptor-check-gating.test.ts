import { describe, expect, test } from "vitest";
import { bootstrapFromSources, elaborateProgram } from "../src/Descriptor.js";
import { diagnosticCatalog } from "../src/Diagnostic.js";

describe("descriptor :check gating, codes, sub-form spans, and repairs", () => {
  test("#1 gates :check behind declared slot :types so invalid slot values report hole-type without crashing :check", () => {
    const prelude = bootstrapFromSources("", `
(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  :types {:name (Declares Move) :strength Int}
  :check (fn [{:keys [strength]}]
    (if (< strength 1)
      [{:message "strength must be at least 1" :at :strength}]
      []))
  :ir MoveIR
  {:kind "Move" :name name :strength strength})`);

    const source = `(move x :strength "two")`;
    const result = elaborateProgram(source, { prelude, sourceId: "moves.lisp" });

    expect(result.ok).toBe(false);
    expect(result.declarations).toEqual([]);
    expect(result.diagnostics).toHaveLength(1);

    const diagnostic = result.diagnostics[0]!;
    expect(diagnostic.code).toBe("elaborate/hole-type");
    expect(diagnostic.message).toContain("Int");
    expect(diagnostic.message).not.toContain("<: expected number");
    expect(source.slice(diagnostic.span!.startOffset, diagnostic.span!.endOffset)).toBe('"two"');
  });

  test("#1 gates :check behind invalid references so :check does not run on unresolved refs", () => {
    const prelude = bootstrapFromSources("", `
(type MoveIR {:kind "Move" :name Symbol})
(form (move name) :types {:name (Declares Move)} :ir MoveIR {:kind "Move" :name name})
(type SetIR {:kind "Set" :target Symbol :reps Int})
(form (set-entry target reps)
  :types {:target (Refers Move) :reps Int}
  :check (fn [{:keys [reps]}]
    (if (< reps 1) [{:message "reps must be positive" :at :reps}] []))
  :ir SetIR
  {:kind "Set" :target target :reps reps})`);

    const source = `(set-entry missing-move 0)`;
    const result = elaborateProgram(source, { prelude, sourceId: "sets.lisp" });

    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]!.code).toBe("elaborate/hole-type");
    expect(source.slice(result.diagnostics[0]!.span!.startOffset, result.diagnostics[0]!.span!.endOffset)).toBe("missing-move");
  });

  test("#3 defaults :check predicate failures to elaborate/check-failed while preserving explicit :code", () => {
    const prelude = bootstrapFromSources("", `
(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  :types {:name (Declares Move) :strength Int}
  :check (fn [{:keys [strength]}]
    (if (< strength 1)
      [{:message "strength must be at least 1" :at :strength}]
      (if (> strength 10)
        [{:code "dose/strength-cap" :message "strength exceeds 10" :at :strength}]
        [])))
  :ir MoveIR
  {:kind "Move" :name name :strength strength})`);

    const tooLow = elaborateProgram(`(move x :strength 0)`, { prelude });
    expect(tooLow.ok).toBe(false);
    expect(tooLow.diagnostics).toHaveLength(1);
    expect(tooLow.diagnostics[0]!.code).toBe("elaborate/check-failed");
    expect(diagnosticCatalog.get("elaborate/check-failed")).toBeDefined();

    const tooHigh = elaborateProgram(`(move x :strength 12)`, { prelude });
    expect(tooHigh.ok).toBe(false);
    expect(tooHigh.diagnostics).toHaveLength(1);
    expect(tooHigh.diagnostics[0]!.code).toBe("dose/strength-cap");
  });

  test("#3 supports plain string and list-of-strings :check return values with elaborate/check-failed", () => {
    const prelude = bootstrapFromSources("", `
(type BoxIR {:kind "Box" :n Int})
(form (box-str n) :types {:n Int} :ir BoxIR
  :check (fn [{:keys [n]}] (if (< n 0) "n must be non-negative" []))
  {:kind "Box" :n n})
(form (box-list n) :types {:n Int} :ir BoxIR
  :check (fn [{:keys [n]}] (if (< n 0) ["n must be non-negative" "try 0 or higher"] []))
  {:kind "Box" :n n})`);

    const single = elaborateProgram(`(box-str -1)`, { prelude });
    expect(single.ok).toBe(false);
    expect(single.diagnostics).toMatchObject([
      { code: "elaborate/check-failed", severity: "error", message: "n must be non-negative" },
    ]);

    const many = elaborateProgram(`(box-list -1)`, { prelude });
    expect(many.ok).toBe(false);
    expect(many.diagnostics).toMatchObject([
      { code: "elaborate/check-failed", severity: "error", message: "n must be non-negative" },
      { code: "elaborate/check-failed", severity: "error", message: "try 0 or higher" },
    ]);
  });

  test("#4 resolves :at slot keywords and nested paths ([:rungs 1] and [:rungs 1 :reps]) to exact child spans", () => {
    const prelude = bootstrapFromSources("", `
(type RungIR {:kind "Rung" :reps Int})
(type rung RungIR)
(form (rung {:keys [reps]})
  :types {:reps Int}
  :ir RungIR
  {:kind "Rung" :reps reps})
(type LadderIR {:kind "Ladder" :name Symbol :sets Int :rungs (List RungIR)})
(form (ladder name {:keys [sets]} rungs ...)
  :types {:name (Declares Ladder) :sets Int :rungs (List rung)}
  :check (fn [{:keys [sets rungs]}]
    (if (< sets 1)
      [{:message "sets must be positive" :at :sets}]
      (if (and (>= (count rungs) 2) (<= (get (nth rungs 1) :reps) (get (nth rungs 0) :reps)))
        [{:message "rung 1 must increase reps" :at [:rungs 1]}
         {:message "reps must exceed previous rung" :at [:rungs 1 :reps]}]
        [])))
  :ir LadderIR
  {:kind "Ladder" :name name :sets sets :rungs rungs})`);

    const badSetsSource = `(ladder warmup :sets 0 (rung :reps 3) (rung :reps 5))`;
    const badSets = elaborateProgram(badSetsSource, { prelude, sourceId: "ladder.lisp" });
    expect(badSets.ok).toBe(false);
    expect(badSets.diagnostics).toHaveLength(1);
    expect(badSets.diagnostics[0]!.code).toBe("elaborate/check-failed");
    expect(badSetsSource.slice(badSets.diagnostics[0]!.span!.startOffset, badSets.diagnostics[0]!.span!.endOffset)).toBe("0");

    const badRungSource = `(ladder climb :sets 3\n  (rung :reps 5)\n  (rung :reps 4))`;
    const badRung = elaborateProgram(badRungSource, { prelude, sourceId: "ladder.lisp" });
    expect(badRung.ok).toBe(false);
    expect(badRung.diagnostics).toHaveLength(2);
    expect(badRung.diagnostics.map(d => d.code)).toEqual(["elaborate/check-failed", "elaborate/check-failed"]);
    expect(badRungSource.slice(badRung.diagnostics[0]!.span!.startOffset, badRung.diagnostics[0]!.span!.endOffset)).toBe("(rung :reps 4)");
    expect(badRungSource.slice(badRung.diagnostics[1]!.span!.startOffset, badRung.diagnostics[1]!.span!.endOffset)).toBe("4");
  });

  test("#5 decodes :fix {:at :difficulty :replace \"5\"} and {:replace ...} into structured diagnostic repairs", () => {
    const prelude = bootstrapFromSources("", `
(type DrillIR {:kind "Drill" :name Symbol :difficulty Int})
(form (drill name {:keys [difficulty]})
  :types {:name (Declares Drill) :difficulty Int}
  :check (fn [{:keys [difficulty]}]
    (if (> difficulty 5)
      [{:message "difficulty must be between 1 and 5"
        :at :difficulty
        :help "Clamp difficulty to 5."
        :fix {:at :difficulty :replace "5"}}]
      (if (< difficulty 1)
        [{:message "difficulty must be at least 1"
          :at :difficulty
          :fix {:replace "1"}}]
        [])))
  :ir DrillIR
  {:kind "Drill" :name name :difficulty difficulty})`);

    const highSource = `(drill sprint :difficulty 9)`;
    const highResult = elaborateProgram(highSource, { prelude, sourceId: "drill.lisp" });
    expect(highResult.ok).toBe(false);
    expect(highResult.diagnostics).toHaveLength(1);

    const highDiag = highResult.diagnostics[0]!;
    expect(highDiag.code).toBe("elaborate/check-failed");
    expect(highDiag.help).toBe("Clamp difficulty to 5.");
    expect(highDiag.fix).toEqual([
      {
        span: expect.objectContaining({
          sourceId: "drill.lisp",
          startOffset: highSource.indexOf("9"),
          endOffset: highSource.indexOf("9") + 1,
        }),
        newText: "5",
      },
    ]);

    const edit = highDiag.fix![0]!;
    const repaired = highSource.slice(0, edit.span.startOffset) + edit.newText + highSource.slice(edit.span.endOffset);
    expect(repaired).toBe(`(drill sprint :difficulty 5)`);
    expect(elaborateProgram(repaired, { prelude }).ok).toBe(true);

    const lowSource = `(drill sprint :difficulty 0)`;
    const lowResult = elaborateProgram(lowSource, { prelude, sourceId: "drill.lisp" });
    expect(lowResult.ok).toBe(false);
    expect(lowResult.diagnostics[0]!.fix).toEqual([
      {
        span: expect.objectContaining({
          sourceId: "drill.lisp",
          startOffset: lowSource.indexOf("0"),
          endOffset: lowSource.indexOf("0") + 1,
        }),
        newText: "1",
      },
    ]);
  });

  test("diag/error normalizes keyword :code, resolves nested :at paths, and preserves :help/:details", () => {
    const prelude = bootstrapFromSources("", `
(type RungIR {:kind "Rung" :level Int :reps Int})
(type rung RungIR)
(form (rung {:keys [level reps]})
  :types {:level Int :reps Int}
  :ir RungIR
  {:kind "Rung" :level level :reps reps})
(type LadderIR {:kind "Ladder" :name Symbol :rungs (List RungIR)})
(form (ladder name rungs ...)
  :types {:name (Declares Ladder) :rungs (List rung)}
  :check (fn [{:keys [rungs]}]
    (if (and (>= (count rungs) 2) (> (- (get (nth rungs 1) :level) (get (nth rungs 0) :level)) 1))
      [(diag/error
         :code :dose/skipped-level
         :message "rung 1 skipped a level"
         :at [:rungs 1]
         :help "Increase level by 1 per rung."
         :details {:expected 2 :actual (get (nth rungs 1) :level)})]
      []))
  :ir LadderIR
  {:kind "Ladder" :name name :rungs rungs})`);

    const source = `(ladder climb\n  (rung :level 1 :reps 5)\n  (rung :level 3 :reps 5))`;
    const result = elaborateProgram(source, { prelude, sourceId: "ladder.lisp" });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);

    const diag = result.diagnostics[0]!;
    expect(diag.code).toBe("dose/skipped-level");
    expect(diag.severity).toBe("error");
    expect(diag.message).toBe("rung 1 skipped a level");
    expect(diag.help).toBe("Increase level by 1 per rung.");
    expect(diag.details).toMatchObject({ expected: 2, actual: 3 });
    expect(source.slice(diag.span!.startOffset, diag.span!.endOffset)).toBe("(rung :level 3 :reps 5)");
  });

  test("diag/error supports :fix with :at/:replace/:confidence and plain map :check normalizes keyword :code", () => {
    const prelude = bootstrapFromSources("", `
(type DrillIR {:kind "Drill" :name Symbol :difficulty Int})
(form (drill name {:keys [difficulty]})
  :types {:name (Declares Drill) :difficulty Int}
  :check (fn [{:keys [difficulty]}]
    (if (> difficulty 5)
      [(diag/error
         :code :dose/difficulty-range
         :message "difficulty must be between 1 and 5"
         :at :difficulty
         :help "Clamp difficulty to 5."
         :fix {:at :difficulty :replace "5" :confidence "safe"})]
      (if (< difficulty 1)
        [{:code :dose/difficulty-range
          :message "difficulty must be at least 1"
          :at :difficulty
          :fix [{:replace "1" :confidence "likely"}]}]
        [])))
  :ir DrillIR
  {:kind "Drill" :name name :difficulty difficulty})`);

    const highSource = `(drill sprint :difficulty 9)`;
    const highResult = elaborateProgram(highSource, { prelude, sourceId: "drill.lisp" });
    expect(highResult.ok).toBe(false);
    expect(highResult.diagnostics).toHaveLength(1);

    const highDiag = highResult.diagnostics[0]!;
    expect(highDiag.code).toBe("dose/difficulty-range");
    expect(highDiag.help).toBe("Clamp difficulty to 5.");
    expect(highDiag.fix).toEqual([
      {
        span: expect.objectContaining({
          sourceId: "drill.lisp",
          startOffset: highSource.indexOf("9"),
          endOffset: highSource.indexOf("9") + 1,
        }),
        newText: "5",
      },
    ]);

    const edit = highDiag.fix![0]!;
    const repaired = highSource.slice(0, edit.span.startOffset) + edit.newText + highSource.slice(edit.span.endOffset);
    expect(repaired).toBe(`(drill sprint :difficulty 5)`);
    expect(elaborateProgram(repaired, { prelude }).ok).toBe(true);

    const lowSource = `(drill sprint :difficulty 0)`;
    const lowResult = elaborateProgram(lowSource, { prelude, sourceId: "drill.lisp" });
    expect(lowResult.ok).toBe(false);
    expect(lowResult.diagnostics).toHaveLength(1);
    expect(lowResult.diagnostics[0]!.code).toBe("dose/difficulty-range");
    expect(lowResult.diagnostics[0]!.fix).toEqual([
      {
        span: expect.objectContaining({
          sourceId: "drill.lisp",
          startOffset: lowSource.indexOf("0"),
          endOffset: lowSource.indexOf("0") + 1,
        }),
        newText: "1",
      },
    ]);
  });
});
