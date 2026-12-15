import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { Effect } from "effect";
import { bootstrapFromSources } from "../src/descriptor/bootstrap.js";
import { parseFormDescriptors, FormDescriptorSyntaxError } from "../src/descriptor/parse-descriptor.js";
import { DiagnosticCatalog } from "../src/Diagnostic.js";
import type { Diagnostic } from "../src/diagnostic/diagnostic.js";
import { checkPrelude, verifyRejectRepair } from "../src/preludes/check.js";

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
    ["(move dup :strength 2)\\n(move dup :strength 3)" :elaborate/duplicate-declaration]
  ]
  :types {:name (Declares Move) :strength Int}
  :ir MoveIR
  :check (fn [{:keys [strength]}]
    (if (or (< strength 1) (> strength 5))
      [(diag/error :code :dose/difficulty-range :message "strength must be between 1 and 5")]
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
      [(diag/error :code :dose/rung-level-range :message "rung level must be at least 1")]
      []))
  {:kind "Rung" :move move :level level})

(form (ladder name rung ...)
  "Declares a progression ladder composed of consecutive rungs."
  :examples [[(move a :strength 1) (move b :strength 2) (ladder basic (rung a 1) (rung b 2))]]
  :rejects [
    [(ladder empty-l) "dose/empty-ladder"]
    ["(move a :strength 1)\\n(ladder l (rung a 1) (rung a 3))" :dose/skipped-level]
  ]
  :types {:name (Declares Ladder) :rung (List rung)}
  :ir LadderIR
  :check (fn [{:keys [rung]}] (check-ladder-levels rung))
  {:kind "Ladder" :name name :rungs rung})`;

const DOSE_ENTRIES = [
  { code: "dose/difficulty-range", summary: "Move strength is outside 1..5.", explanation: "Use a strength from 1 to 5.", stability: "unstable" as const },
  { code: "dose/rung-level-range", summary: "Rung level must be >= 1.", explanation: "Use a positive integer level.", stability: "unstable" as const },
  { code: "dose/empty-ladder", summary: "Ladder has no rungs.", explanation: "Add at least one rung.", stability: "unstable" as const },
  { code: "dose/skipped-level", summary: "Ladder rungs skip a level.", explanation: "Keep rung levels consecutive starting at 1.", stability: "unstable" as const },
];

function makeCatalog(entries: readonly typeof DOSE_ENTRIES[number][]): DiagnosticCatalog {
  const catalog = new DiagnosticCatalog();
  for (const entry of entries) catalog.register(entry);
  return catalog;
}

describe("Task #1: static diag/error key and repair validation", () => {
  test("rejects unknown diag/error key :repairr and names both :repairr and the form name", () => {
    const src = `(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  "Declares a move."
  :examples [[(move pullup :strength 3)]]
  :types {:name (Declares Move) :strength Int}
  :ir MoveIR
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error :code :dose/difficulty-range :message "too hard" :repairr {:title "Clamp" :confidence :safe})]
      []))
  {:kind "Move" :name name :strength strength})`;

    const result = checkPrelude([{ sourceId: "dose.lisp", source: src }], {
      catalog: makeCatalog([DOSE_ENTRIES[0]!]),
    });
    expect(result.ok).toBe(false);
    const diag = result.diagnostics.find((d) => d.code === "prelude/invalid-diag-key");
    expect(diag, JSON.stringify(result.diagnostics, null, 2)).toBeDefined();
    expect(diag!.severity).toBe("error");
    expect(diag!.message).toContain(":repairr");
    expect(diag!.message).toContain("move");
  });

  test("rejects odd argument count in diag/error", () => {
    const src = `(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  "Declares a move."
  :examples [[(move pullup :strength 3)]]
  :types {:name (Declares Move) :strength Int}
  :ir MoveIR
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error :code :dose/difficulty-range :message)]
      []))
  {:kind "Move" :name name :strength strength})`;

    const result = checkPrelude([{ sourceId: "dose.lisp", source: src }], {
      catalog: makeCatalog([DOSE_ENTRIES[0]!]),
    });
    expect(result.ok).toBe(false);
    const diag = result.diagnostics.find((d) => d.code === "prelude/invalid-diag-key");
    expect(diag).toBeDefined();
    expect(diag!.message).toContain("move");
  });

  test("rejects invalid :confidence and invalid :new-text literals with prelude/invalid-repair", () => {
    const src = `(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  "Declares a move."
  :examples [[(move pullup :strength 3)]]
  :types {:name (Declares Move) :strength Int}
  :ir MoveIR
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error
         :code :dose/difficulty-range
         :message "too hard"
         :repair {:title "Clamp" :confidence :bogus :edits [{:at :strength :new-text "(unclosed"}]})]
      []))
  {:kind "Move" :name name :strength strength})`;

    const result = checkPrelude([{ sourceId: "dose.lisp", source: src }], {
      catalog: makeCatalog([DOSE_ENTRIES[0]!]),
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.some((d) => d.code === "internal/error")).toBe(false);
    const repairErrors = result.diagnostics.filter((d) => d.code === "prelude/invalid-repair");
    expect(repairErrors.length).toBe(2);
    expect(repairErrors.some((d) => d.message.includes("bogus") && d.message.includes("move"))).toBe(true);
    expect(repairErrors.some((d) => d.message.includes(":new-text") && d.message.includes("move"))).toBe(true);
  });
});

describe("Task #2: malformed --catalog validation in host preludeCheck", () => {
  async function loadHostPreludeCheck() {
    const modPath = resolve(import.meta.dirname, "../../host/src/prelude-check.ts");
    return (await import(modPath)) as {
      parseConsumerCatalogJson: (text: string, sourceId?: string) =>
        | { ok: true; catalog: DiagnosticCatalog }
        | { ok: false; diagnostics: readonly Diagnostic[] };
      preludeCheck: (args: readonly string[]) => { ok: boolean; diagnostics: readonly Diagnostic[] };
    };
  }

  test("returns coded catalog/* diagnostics with entry index and field name (never internal/error)", async () => {
    const { parseConsumerCatalogJson } = await loadHostPreludeCheck();

    const invalidJson = parseConsumerCatalogJson("{not-json", "bad.json");
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.diagnostics[0]?.code).toBe("catalog/invalid-json");
      expect(invalidJson.diagnostics.some((d) => d.code === "internal/error")).toBe(false);
    }

    const nonArray = parseConsumerCatalogJson(JSON.stringify({ code: "dose/a" }), "obj.json");
    expect(nonArray.ok).toBe(false);
    if (!nonArray.ok) {
      expect(nonArray.diagnostics[0]?.code).toBe("catalog/invalid-format");
    }

    const malformedEntries = parseConsumerCatalogJson(
      JSON.stringify([
        { code: "dose/a", explanation: "Missing summary.", stability: "unstable" },
        { code: "dose/b", summary: "Bad stability.", explanation: "Details.", stability: "beta" },
      ]),
      "entries.json",
    );
    expect(malformedEntries.ok).toBe(false);
    if (!malformedEntries.ok) {
      expect(malformedEntries.diagnostics.some((d) => d.code === "internal/error")).toBe(false);
      const missingSummary = malformedEntries.diagnostics.find((d) => d.code === "catalog/missing-field");
      expect(missingSummary).toBeDefined();
      expect(missingSummary!.message).toContain("0");
      expect(missingSummary!.message).toContain("summary");

      const badStability = malformedEntries.diagnostics.find((d) => d.code === "catalog/invalid-stability");
      expect(badStability).toBeDefined();
      expect(badStability!.message).toContain("1");
      expect(badStability!.message).toContain("stability");
    }
  });

  test("preludeCheck CLI entry returns structured catalog/* failure on malformed --catalog file", async () => {
    const { preludeCheck } = await loadHostPreludeCheck();
    const dir = mkdtempSync(join(tmpdir(), "forma-catalog-test-"));
    try {
      const preludeFile = join(dir, "dose.lisp");
      const catalogFile = join(dir, "catalog.json");
      writeFileSync(preludeFile, dosePrelude);
      writeFileSync(
        catalogFile,
        JSON.stringify([{ code: "dose/difficulty-range", explanation: "no summary", stability: "unstable" }]),
      );
      const response = preludeCheck([preludeFile, "--catalog", catalogFile]);
      expect(response.ok).toBe(false);
      expect(response.diagnostics.some((d) => d.code === "internal/error")).toBe(false);
      expect(response.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "catalog/missing-field",
          severity: "error",
        }),
      );
      const diag = response.diagnostics.find((d) => d.code === "catalog/missing-field")!;
      expect(diag.message).toContain("0");
      expect(diag.message).toContain("summary");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Task #3: consumer catalog coverage enforcement", () => {
  test("partial catalog (1 of 4 dose codes) fails listing all 3 missing codes", () => {
    const partial = makeCatalog([DOSE_ENTRIES[0]!]);
    const result = checkPrelude([{ sourceId: "dose.lisp", source: dosePrelude }], {
      catalog: partial,
    });
    expect(result.ok).toBe(false);
    const coverageDiags = result.diagnostics.filter((d) => d.code === "prelude/diagnostic-coverage");
    expect(coverageDiags.length).toBe(3);
    const combined = coverageDiags.map((d) => d.message).join("\n");
    expect(combined).toContain("dose/rung-level-range");
    expect(combined).toContain("dose/empty-ladder");
    expect(combined).toContain("dose/skipped-level");
  });

  test("unused catalog entry produces prelude/unused-diagnostic warning", () => {
    const withUnused = makeCatalog([
      ...DOSE_ENTRIES,
      { code: "dose/unused-legacy", summary: "Unused.", explanation: "No longer emitted.", stability: "unstable" },
    ]);
    const result = checkPrelude([{ sourceId: "dose.lisp", source: dosePrelude }], {
      catalog: withUnused,
    });
    expect(result.ok).toBe(true);
    const unused = result.diagnostics.filter((d) => d.code === "prelude/unused-diagnostic");
    expect(unused.length).toBe(1);
    expect(unused[0]!.severity).toBe("warning");
    expect(unused[0]!.message).toContain("dose/unused-legacy");
  });

  test("full 4-code dose catalog passes with zero coverage errors and zero unused warnings", () => {
    const result = checkPrelude([{ sourceId: "dose.lisp", source: dosePrelude }], {
      catalog: makeCatalog(DOSE_ENTRIES),
    });
    expect(result.ok, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
    expect(result.diagnostics.filter((d) => d.code === "prelude/diagnostic-coverage")).toHaveLength(0);
    expect(result.diagnostics.filter((d) => d.code === "prelude/unused-diagnostic")).toHaveLength(0);
  });
});

describe("Task #6: :rejects :repair and :becomes parsing and verification", () => {
  test("parses :rejects entries with :repair and :becomes options", () => {
    const src = `(__form-descriptor move
  (:doc "Declares a move.")
  (:examples "(move pullup :strength 3)")
  (:rejects
    ["(move too-hard :strength 6)" "dose/difficulty-range" :repair "Clamp difficulty to 5" :becomes "(move too-hard :strength 5)"]
    [(move too-easy :strength 0) :dose/difficulty-range :repair "Clamp difficulty to 1"]))`;

    const [descriptor] = Effect.runSync(parseFormDescriptors(src));
    expect(descriptor?.rejects).toEqual([
      {
        source: "(move too-hard :strength 6)",
        expectedCode: "dose/difficulty-range",
        repair: "Clamp difficulty to 5",
        becomes: "(move too-hard :strength 5)",
      },
      {
        source: "(move too-easy :strength 0)",
        expectedCode: "dose/difficulty-range",
        repair: "Clamp difficulty to 1",
      },
    ]);
  });

  test("rejects :becomes without :repair and unknown :rejects option keys", () => {
    const missingRepair = `(__form-descriptor move
  (:doc "Declares a move.")
  (:rejects ["(move x :strength 6)" "dose/difficulty-range" :becomes "(move x :strength 5)"]))`;
    expect(() => Effect.runSync(parseFormDescriptors(missingRepair))).toThrow(FormDescriptorSyntaxError);

    const unknownKey = `(__form-descriptor move
  (:doc "Declares a move.")
  (:rejects ["(move x :strength 6)" "dose/difficulty-range" :bogus "x"]))`;
    expect(() => Effect.runSync(parseFormDescriptors(unknownKey))).toThrow(FormDescriptorSyntaxError);
  });

  test("verifyRejectRepair checks missing repair, :becomes mismatch, ineffective repair, and passing repair", () => {
    const prelude = bootstrapFromSources([{ sourceId: "dose.lisp", source: dosePrelude }]);
    const source = "(move too-hard :strength 6)";
    const sixOffset = source.indexOf("6");
    const span = { sourceId: "dose.lisp", startOffset: 0, endOffset: 10 };

    // 1. Missing repair
    const missing = verifyRejectRepair({
      formName: "move",
      index: 0,
      reject: {
        source,
        expectedCode: "dose/difficulty-range",
        repair: "Clamp difficulty to 5",
        becomes: "(move too-hard :strength 5)",
      },
      matchingDiagnostics: [{ code: "dose/difficulty-range", severity: "error", message: "bad" }],
      prelude,
      sourceId: "dose.lisp",
      span,
    });
    expect(missing.diagnostics.map((d) => d.code)).toEqual(["prelude/reject-missing-repair"]);

    // 2. Valid repair matching :becomes and eliminating the error
    const valid = verifyRejectRepair({
      formName: "move",
      index: 0,
      reject: {
        source,
        expectedCode: "dose/difficulty-range",
        repair: "Clamp difficulty to 5",
        becomes: "(move too-hard :strength 5)",
      },
      matchingDiagnostics: [
        {
          code: "dose/difficulty-range",
          severity: "error",
          message: "bad",
          repairs: [
            {
              id: "clamp-5",
              title: "Clamp difficulty to 5",
              confidence: "safe",
              edits: [
                {
                  span: { sourceId: "dose.lisp#move-reject-1", startOffset: sixOffset, endOffset: sixOffset + 1 },
                  newText: "5",
                },
              ],
            },
          ],
        },
      ],
      prelude,
      sourceId: "dose.lisp",
      span,
    });
    expect(valid.diagnostics).toEqual([]);
    expect(valid.exercisedTitles).toContain("Clamp difficulty to 5");

    // 3. Mismatched :becomes
    const mismatch = verifyRejectRepair({
      formName: "move",
      index: 0,
      reject: {
        source,
        expectedCode: "dose/difficulty-range",
        repair: "Clamp difficulty to 5",
        becomes: "(move too-hard :strength 4)",
      },
      matchingDiagnostics: [
        {
          code: "dose/difficulty-range",
          severity: "error",
          message: "bad",
          repairs: [
            {
              id: "clamp-5",
              title: "Clamp difficulty to 5",
              confidence: "safe",
              edits: [
                {
                  span: { sourceId: "dose.lisp#move-reject-1", startOffset: sixOffset, endOffset: sixOffset + 1 },
                  newText: "5",
                },
              ],
            },
          ],
        },
      ],
      prelude,
      sourceId: "dose.lisp",
      span,
    });
    expect(mismatch.diagnostics.map((d) => d.code)).toEqual(["prelude/reject-repair-mismatch"]);
    expect(mismatch.diagnostics[0]!.message).toContain("(move too-hard :strength 4)");
    expect(mismatch.diagnostics[0]!.message).toContain("(move too-hard :strength 5)");

    // 4. Ineffective repair (replaces 6 with 7 so dose/difficulty-range still fires)
    const ineffective = verifyRejectRepair({
      formName: "move",
      index: 0,
      reject: {
        source,
        expectedCode: "dose/difficulty-range",
        repair: "Bad clamp",
      },
      matchingDiagnostics: [
        {
          code: "dose/difficulty-range",
          severity: "error",
          message: "bad",
          repairs: [
            {
              id: "bad-clamp",
              title: "Bad clamp",
              confidence: "safe",
              edits: [
                {
                  span: { sourceId: "dose.lisp#move-reject-1", startOffset: sixOffset, endOffset: sixOffset + 1 },
                  newText: "7",
                },
              ],
            },
          ],
        },
      ],
      prelude,
      sourceId: "dose.lisp",
      span,
    });
    expect(ineffective.diagnostics.map((d) => d.code)).toEqual(["prelude/reject-repair-ineffective"]);
  });

  test("emits prelude/unexercised-repair warning when declared repair title is not exercised by :rejects", () => {
    const src = `(type MoveIR {:kind "Move" :name Symbol :strength Int})
(form (move name {:keys [strength]})
  "Declares a move."
  :examples [[(move pullup :strength 3)]]
  :rejects [["(move x :strength 6)" :dose/difficulty-range]]
  :types {:name (Declares Move) :strength Int}
  :ir MoveIR
  :check (fn [{:keys [strength]}]
    (if (> strength 5)
      [(diag/error
         :code :dose/difficulty-range
         :message "strength must be between 1 and 5"
         :repair {:title "Clamp difficulty to 5" :confidence :safe :edits [{:at :strength :new-text "5"}]})]
      []))
  {:kind "Move" :name name :strength strength})`;

    const result = checkPrelude([{ sourceId: "dose.lisp", source: src }], {
      catalog: makeCatalog([DOSE_ENTRIES[0]!]),
    });
    expect(result.ok, JSON.stringify(result.diagnostics, null, 2)).toBe(true);
    const unexercised = result.diagnostics.filter((d) => d.code === "prelude/unexercised-repair");
    expect(unexercised).toHaveLength(1);
    expect(unexercised[0]!.severity).toBe("warning");
    expect(unexercised[0]!.message).toContain("Clamp difficulty to 5");
    expect(unexercised[0]!.message).toContain("move");
  });
});
