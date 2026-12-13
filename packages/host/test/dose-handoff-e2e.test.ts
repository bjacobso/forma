import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { bootstrapFromSources, elaborateProgram } from "@forma-language/core/descriptor";
import { applyRepairPlan, computeSourceDigest } from "@forma-language/core/diagnostic";
import { preludeCheck } from "../src/prelude-check.js";

const cliPath = resolve(import.meta.dirname, "../dist/cli.mjs");

const DOSE_PRELUDE = `(type MoveIR {:kind "Move" :name Symbol :strength Int})
(type RungIR {:kind "Rung" :move Symbol :level Int :sets Int :per-set Int :unit Keyword})
(type LadderIR {:kind "Ladder" :name Symbol :rungs (List RungIR)})

(define check-ladder [rungs]
  (if (< (count rungs) 2)
    [(diag/error
       :code :dose/short-ladder
       :message "ladder must have at least 2 rungs")]
    (let [r0 (nth rungs 0)
          r1 (nth rungs 1)
          l0 (get r0 :level)
          l1 (get r1 :level)]
      (if (not (= l1 (+ l0 1)))
        [(diag/error
           :code :dose/ladder-order
           :message "ladder rungs must increase consecutively by 1"
           :slot :rung
           :index 1
           :repairs [{:title "Renumber rung to level 2"
                      :confidence :likely
                      :new-text (str "(rung " (get r1 :move) " " (+ l0 1) " " (get r1 :sets) " " (get r1 :per-set) " " (get r1 :unit) ")")}
                     {:title "Insert missing level-2 rung"
                      :confidence :speculative
                      :edit {:insert-before {:slot :rung :index 1}
                             :new-text (str "(rung " (get r0 :move) " " (+ l0 1) " " (get r0 :sets) " " (get r0 :per-set) " " (get r0 :unit) ") ")}}])]
        []))))

(form (move name {:keys [strength]})
  "Declares a movement with a strength rating from 1 to 5."
  :examples [[(move pullup :strength 3)]]
  :rejects [
    ["(move too-hard :strength 6)" "dose/strength-range" :repair "Clamp strength to 5" :becomes "(move too-hard :strength 5)"]
    ["(move too-easy :strength 0)" "dose/strength-range" :repair "Clamp strength to 1" :becomes "(move too-easy :strength 1)"]
  ]
  :types {:name (Declares Move) :strength Int}
  :ir MoveIR
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error
         :code :dose/strength-range
         :message "strength must be between 1 and 5"
         :slot :strength
         :repair {:title "Clamp strength to 5" :confidence :likely :new-text "5"})]
      (if (< strength 1)
        [(diag/error
           :code :dose/strength-range
           :message "strength must be between 1 and 5"
           :slot :strength
           :repair {:title "Clamp strength to 1" :confidence :likely :new-text "1"})]
        [])))
  {:kind "Move" :name name :strength strength})

(form (rung move level sets per-set unit)
  "A single rung in a progression ladder."
  :examples [[(move a :strength 1) (move b :strength 2) (ladder basic (rung a 1 3 8 :reps) (rung b 2 3 8 :reps))]]
  :rejects [
    ["(move a :strength 1)\n(move b :strength 2)\n(ladder p (rung a 1 0 8 :reps) (rung b 2 3 8 :reps))" "dose/positive-prescription" :repair "Set sets to 1" :becomes "(move a :strength 1)\n(move b :strength 2)\n(ladder p (rung a 1 1 8 :reps) (rung b 2 3 8 :reps))"]
    ["(move a :strength 1)\n(move b :strength 2)\n(ladder p (rung a 1 3 0 :reps) (rung b 2 3 8 :reps))" "dose/positive-prescription" :repair "Set per-set to 1" :becomes "(move a :strength 1)\n(move b :strength 2)\n(ladder p (rung a 1 3 1 :reps) (rung b 2 3 8 :reps))"]
  ]
  :types {:move (Refers Move) :level Int :sets Int :per-set Int :unit Keyword}
  :ir RungIR
  :check (fn [{:keys [sets per-set]}]
    (if (< sets 1)
      [(diag/error
         :code :dose/positive-prescription
         :message "sets must be at least 1"
         :slot :sets
         :repair {:title "Set sets to 1" :confidence :likely :new-text "1"})]
      (if (< per-set 1)
        [(diag/error
           :code :dose/positive-prescription
           :message "per-set must be at least 1"
           :slot :per-set
           :repair {:title "Set per-set to 1" :confidence :likely :new-text "1"})]
        [])))
  {:kind "Rung" :move move :level level :sets sets :per-set per-set :unit unit})

(form (ladder name rung ...)
  "Declares a progression ladder with consecutive rungs."
  :examples [[(move a :strength 1) (move b :strength 2) (ladder pullup (rung a 1 3 8 :reps) (rung b 2 3 8 :reps))]]
  :rejects [
    ["(move a :strength 1)\n(ladder short (rung a 1 3 8 :reps))" "dose/short-ladder"]
    ["(move a :strength 1)\n(move c :strength 3)\n(ladder pullup (rung a 1 3 8 :reps) (rung c 3 3 8 :reps))" "dose/ladder-order" :repair "Renumber rung to level 2" :becomes "(move a :strength 1)\n(move c :strength 3)\n(ladder pullup (rung a 1 3 8 :reps) (rung c 2 3 8 :reps))"]
    ["(move a :strength 1)\n(move c :strength 3)\n(ladder pullup (rung a 1 3 8 :reps) (rung c 3 3 8 :reps))" "dose/ladder-order" :repair "Insert missing level-2 rung" :becomes "(move a :strength 1)\n(move c :strength 3)\n(ladder pullup (rung a 1 3 8 :reps) (rung a 2 3 8 :reps) (rung c 3 3 8 :reps))"]
  ]
  :types {:name (Declares Ladder) :rung (List rung)}
  :ir LadderIR
  :check (fn [{:keys [rung]}] (check-ladder rung))
  {:kind "Ladder" :name name :rungs rung})
`;

const DOSE_CATALOG = [
  {
    code: "dose/strength-range",
    summary: "Move strength must be between 1 and 5.",
    explanation: "Use an integer strength rating from 1 through 5.",
    stability: "stable",
  },
  {
    code: "dose/positive-prescription",
    summary: "Rung sets and per-set counts must be positive.",
    explanation: "Prescribe at least 1 set and at least 1 rep/second per set.",
    stability: "stable",
  },
  {
    code: "dose/short-ladder",
    summary: "Ladder must contain at least two rungs.",
    explanation: "A progression ladder requires at least 2 rungs to progress across.",
    stability: "stable",
  },
  {
    code: "dose/ladder-order",
    summary: "Ladder rungs must increase consecutively by 1.",
    explanation: "Keep rung levels consecutive without gaps (e.g. 1, 2, 3).",
    stability: "stable",
  },
] as const;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "forma-dose-e2e-"));
  tempDirs.push(dir);
  return dir;
}

function writeDoseFixtures(
  dir: string,
  preludeSource: string = DOSE_PRELUDE,
  catalogData: unknown = DOSE_CATALOG,
): { preludePath: string; catalogPath: string } {
  const preludePath = join(dir, "dose.lisp");
  const catalogPath = join(dir, "dose-diagnostics.json");
  writeFileSync(preludePath, preludeSource, "utf8");
  writeFileSync(catalogPath, JSON.stringify(catalogData, null, 2), "utf8");
  return { preludePath, catalogPath };
}

function runCli(args: readonly string[], cwd: string) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("dose 0.10.0 handoff & hook-repairs end-to-end acceptance", () => {
  test("Task #1: unknown diag/error key :repairr on move fails preludeCheck naming :repairr and move", () => {
    const dir = makeTempDir();
    const brokenPrelude = DOSE_PRELUDE.replace(
      `:repair {:title "Clamp strength to 5" :confidence :likely :new-text "5"}`,
      `:repairr {:title "x"}`,
    );
    const { preludePath, catalogPath } = writeDoseFixtures(dir, brokenPrelude);

    const result = preludeCheck([preludePath, "--catalog", catalogPath]);
    expect(result.ok).toBe(false);
    const diag = result.diagnostics.find((d) => d.code === "prelude/invalid-diag-key");
    expect(diag, JSON.stringify(result.diagnostics, null, 2)).toBeDefined();
    expect(diag!.severity).toBe("error");
    expect(diag!.message).toContain(":repairr");
    expect(diag!.message).toContain("move");
  });

  test("Task #2: malformed catalog (missing summary or bad stability) fails preludeCheck with coded catalog/* diagnostics", () => {
    const dir = makeTempDir();
    const badCatalog = [
      {
        code: "dose/strength-range",
        explanation: "Missing summary field.",
        stability: "stable",
      },
      {
        code: "dose/positive-prescription",
        summary: "Bad stability value.",
        explanation: "Uses unsupported stability.",
        stability: "experimental",
      },
      DOSE_CATALOG[2],
      DOSE_CATALOG[3],
    ];
    const { preludePath, catalogPath } = writeDoseFixtures(dir, DOSE_PRELUDE, badCatalog);

    const result = preludeCheck([preludePath, "--catalog", catalogPath]);
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "internal/error")).toBe(false);

    const missingSummary = result.diagnostics.find((d) => d.code === "catalog/missing-field");
    expect(missingSummary, JSON.stringify(result.diagnostics, null, 2)).toBeDefined();
    expect(missingSummary!.message).toContain("0");
    expect(missingSummary!.message).toContain("summary");

    const badStability = result.diagnostics.find((d) => d.code === "catalog/invalid-stability");
    expect(badStability, JSON.stringify(result.diagnostics, null, 2)).toBeDefined();
    expect(badStability!.message).toContain("1");
    expect(badStability!.message).toContain("stability");
  });

  test("Task #3: partial catalog lists 3 missing codes; full 4-code catalog passes; unused entry warns", () => {
    const dir = makeTempDir();

    // Partial catalog (1 of 4 codes)
    const partial = writeDoseFixtures(dir, DOSE_PRELUDE, [DOSE_CATALOG[0]]);
    const partialRes = preludeCheck([partial.preludePath, "--catalog", partial.catalogPath]);
    expect(partialRes.ok).toBe(false);
    const coverageDiags = partialRes.diagnostics.filter(
      (d) => d.code === "prelude/diagnostic-coverage",
    );
    expect(coverageDiags).toHaveLength(3);
    const combined = coverageDiags.map((d) => d.message).join("\n");
    expect(combined).toContain("dose/positive-prescription");
    expect(combined).toContain("dose/short-ladder");
    expect(combined).toContain("dose/ladder-order");

    // Full 4-code catalog passes cleanly
    const full = writeDoseFixtures(dir, DOSE_PRELUDE, DOSE_CATALOG);
    const fullRes = preludeCheck([full.preludePath, "--catalog", full.catalogPath]);
    expect(fullRes.ok, JSON.stringify(fullRes.diagnostics, null, 2)).toBe(true);
    expect(fullRes.diagnostics.filter((d) => d.code === "prelude/diagnostic-coverage")).toHaveLength(0);
    expect(fullRes.diagnostics.filter((d) => d.code === "prelude/unused-diagnostic")).toHaveLength(0);

    // Unused catalog entry produces a warning
    const withUnused = writeDoseFixtures(dir, DOSE_PRELUDE, [
      ...DOSE_CATALOG,
      {
        code: "dose/unused-legacy",
        summary: "Legacy unused diagnostic.",
        explanation: "No form emits this diagnostic anymore.",
        stability: "unstable",
      },
    ]);
    const unusedRes = preludeCheck([withUnused.preludePath, "--catalog", withUnused.catalogPath]);
    expect(unusedRes.ok, JSON.stringify(unusedRes.diagnostics, null, 2)).toBe(true);
    const unusedWarnings = unusedRes.diagnostics.filter(
      (d) => d.code === "prelude/unused-diagnostic",
    );
    expect(unusedWarnings).toHaveLength(1);
    expect(unusedWarnings[0]!.severity).toBe("warning");
    expect(unusedWarnings[0]!.message).toContain("dose/unused-legacy");
  });

  test("Task #4: forma describe --prelude dose.lisp --format json and forma explain dose/ladder-order --prelude dose.lisp return dose codes", () => {
    const dir = makeTempDir();
    const { preludePath } = writeDoseFixtures(dir);

    const describeRes = runCli(["describe", "--prelude", preludePath, "--format", "json"], dir);
    expect(describeRes.status, describeRes.stderr).toBe(0);
    const described = JSON.parse(describeRes.stdout) as {
      diagnostics: unknown[];
      diagnosticCatalog: { code: string; forms: string[]; summary: string }[];
    };
    expect(described.diagnostics).toEqual([]);
    expect(described.diagnosticCatalog.map((entry) => entry.code)).toEqual([
      "dose/ladder-order",
      "dose/positive-prescription",
      "dose/short-ladder",
      "dose/strength-range",
    ]);

    const explainRes = runCli(["explain", "dose/ladder-order", "--prelude", preludePath, "--json"], dir);
    expect(explainRes.status, explainRes.stderr).toBe(0);
    expect(JSON.parse(explainRes.stdout)).toMatchObject({
      ok: true,
      value: {
        code: "dose/ladder-order",
        forms: ["ladder"],
        summary: "ladder rungs must increase consecutively by 1",
      },
      diagnostics: [],
    });
  });

  test("Task #5: dose/ladder-order with :slot :rung :index 1 spans ONLY (rung c 3 3 8 :reps)", () => {
    const prelude = bootstrapFromSources([{ sourceId: "dose.lisp", source: DOSE_PRELUDE }]);
    const source = `(move a :strength 1)\n(move c :strength 3)\n(ladder pullup\n  (rung a 1 3 8 :reps)\n  (rung c 3 3 8 :reps))`;
    const result = elaborateProgram(source, { prelude, sourceId: "program.lisp" });
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toHaveLength(1);

    const diag = result.diagnostics[0]!;
    expect(diag.code).toBe("dose/ladder-order");
    expect(diag.span).toBeDefined();
    expect(source.slice(diag.span!.startOffset, diag.span!.endOffset)).toBe(
      "(rung c 3 3 8 :reps)",
    );
  });

  test("Task #6: full worked dose.lisp passes preludeCheck, repairs elaborate & apply cleanly, and bad repairs fail with coded diagnostics", () => {
    const dir = makeTempDir();
    const { preludePath, catalogPath } = writeDoseFixtures(dir);

    // 1. Full worked dose.lisp with :rejects :repair / :becomes passes preludeCheck with zero warnings/errors.
    const checked = preludeCheck([preludePath, "--catalog", catalogPath]);
    expect(checked.ok, JSON.stringify(checked.diagnostics, null, 2)).toBe(true);
    expect(checked.diagnostics).toEqual([]);

    // 2. Elaborating (move too-hard :strength 6) returns fix[] and repairs[] with id, title, confidence, sourceDigest, span on 6.
    const prelude = bootstrapFromSources([{ sourceId: "dose.lisp", source: DOSE_PRELUDE }]);
    const moveSource = `(move too-hard :strength 6)`;
    const moveRes = elaborateProgram(moveSource, { prelude, sourceId: "moves.lisp" });
    expect(moveRes.ok).toBe(false);
    expect(moveRes.diagnostics).toHaveLength(1);

    const moveDiag = moveRes.diagnostics[0]!;
    const sixOffset = moveSource.indexOf("6");
    expect(moveDiag.code).toBe("dose/strength-range");
    expect(moveSource.slice(moveDiag.span!.startOffset, moveDiag.span!.endOffset)).toBe("6");
    expect(moveDiag.fix).toEqual([
      {
        span: expect.objectContaining({
          sourceId: "moves.lisp",
          startOffset: sixOffset,
          endOffset: sixOffset + 1,
        }),
        newText: "5",
      },
    ]);
    expect(moveDiag.repairs).toEqual([
      {
        id: "dose/strength-range:clamp-strength-to-5",
        title: "Clamp strength to 5",
        confidence: "likely",
        sourceDigest: computeSourceDigest(moveSource),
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

    const applied = applyRepairPlan(moveSource, moveDiag.repairs![0]!, "moves.lisp");
    expect(applied).toEqual({ ok: true, source: `(move too-hard :strength 5)` });
    if (applied.ok) {
      const rechecked = elaborateProgram(applied.source, { prelude, sourceId: "moves.lisp" });
      expect(rechecked.ok, JSON.stringify(rechecked.diagnostics, null, 2)).toBe(true);
      expect(rechecked.diagnostics).toEqual([]);
    }

    // 3. A repair that leaves the same code firing fails preludeCheck with prelude/reject-repair-ineffective.
    const ineffectivePrelude = DOSE_PRELUDE.replace(
      `:repair {:title "Clamp strength to 5" :confidence :likely :new-text "5"}`,
      `:repair {:title "Clamp strength to 5" :confidence :likely :new-text "7"}`,
    ).replace(
      `["(move too-hard :strength 6)" "dose/strength-range" :repair "Clamp strength to 5" :becomes "(move too-hard :strength 5)"]`,
      `["(move too-hard :strength 6)" "dose/strength-range" :repair "Clamp strength to 5"]`,
    );
    const ineffectiveFiles = writeDoseFixtures(dir, ineffectivePrelude);
    const ineffectiveRes = preludeCheck([
      ineffectiveFiles.preludePath,
      "--catalog",
      ineffectiveFiles.catalogPath,
    ]);
    expect(ineffectiveRes.ok).toBe(false);
    expect(ineffectiveRes.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "prelude/reject-repair-ineffective",
        severity: "error",
      }),
    );

    // 4. Bad :confidence or unparseable :new-text fails with a coded validation diagnostic, never internal/error.
    const badConfidencePrelude = DOSE_PRELUDE.replace(
      `:repair {:title "Clamp strength to 5" :confidence :likely :new-text "5"}`,
      `:repair {:title "Clamp strength to 5" :confidence :guaranteed :new-text "5"}`,
    );
    const badConfidenceFiles = writeDoseFixtures(dir, badConfidencePrelude);
    const badConfidenceCheck = preludeCheck([
      badConfidenceFiles.preludePath,
      "--catalog",
      badConfidenceFiles.catalogPath,
    ]);
    expect(badConfidenceCheck.ok).toBe(false);
    expect(badConfidenceCheck.diagnostics.some((d) => d.code === "internal/error")).toBe(false);
    expect(badConfidenceCheck.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "prelude/invalid-repair",
        severity: "error",
      }),
    );

    const badNewTextPrelude = DOSE_PRELUDE.replace(
      `:repair {:title "Clamp strength to 5" :confidence :likely :new-text "5"}`,
      `:repair {:title "Clamp strength to 5" :confidence :likely :new-text "(unclosed"}`,
    );
    const badNewTextFiles = writeDoseFixtures(dir, badNewTextPrelude);
    const badNewTextCheck = preludeCheck([
      badNewTextFiles.preludePath,
      "--catalog",
      badNewTextFiles.catalogPath,
    ]);
    expect(badNewTextCheck.ok).toBe(false);
    expect(badNewTextCheck.diagnostics.some((d) => d.code === "internal/error")).toBe(false);
    expect(badNewTextCheck.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "prelude/invalid-repair",
        severity: "error",
      }),
    );

    // Also verify runtime elaboration of bad :confidence / unparseable :new-text fails with elaborate/validation-failed.
    const runtimeBadConf = elaborateProgram(moveSource, {
      prelude: bootstrapFromSources([{ sourceId: "dose.lisp", source: badConfidencePrelude }]),
      sourceId: "moves.lisp",
    });
    expect(runtimeBadConf.ok).toBe(false);
    expect(runtimeBadConf.diagnostics[0]?.code).toBe("elaborate/validation-failed");
    expect(runtimeBadConf.diagnostics.some((d) => d.code === "internal/error")).toBe(false);

    const runtimeBadText = elaborateProgram(moveSource, {
      prelude: bootstrapFromSources([{ sourceId: "dose.lisp", source: badNewTextPrelude }]),
      sourceId: "moves.lisp",
    });
    expect(runtimeBadText.ok).toBe(false);
    expect(runtimeBadText.diagnostics[0]?.code).toBe("elaborate/validation-failed");
    expect(runtimeBadText.diagnostics.some((d) => d.code === "internal/error")).toBe(false);
  });
});
