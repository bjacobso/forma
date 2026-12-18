import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  analyzeLiterateDocument,
  applyLiterateBlockRepair,
  runLiterateEffect,
  spliceLiterateBlock,
} from "./literate";

const homepageMarkdown = readFileSync(
  resolve(import.meta.dirname, "../../../../docs/.vitepress/theme/homepage.forma.md"),
  "utf8",
);

describe("literate homepage document", () => {
  test("extracts all 5 forma blocks and passes every progressive compiler stage", async () => {
    const snap = await analyzeLiterateDocument(homepageMarkdown);
    expect(snap.blocks).toHaveLength(5);
    expect(snap.syntax.ok).toBe(true);
    expect(snap.syntax.evaluatedValue).toBe("2");
    expect(snap.syntax.forms.length).toBeGreaterThanOrEqual(3);

    expect(snap.inference.ok).toBe(true);
    expect(snap.inference.bindings.length).toBeGreaterThanOrEqual(4);
    expect(snap.inference.evaluatedValue).toContain(":worker \"w-1042\"");

    expect(snap.programmable.ok).toBe(true);
    expect(snap.programmable.declarations).toHaveLength(2);
    expect(snap.programmable.declarations[0]?.payload).toMatchObject({
      kind: "Requirement",
      name: "tax-withholding",
      form: "irs.w-4-2026",
      assignee: "employee",
    });

    expect(snap.effects.ok).toBe(true);
    expect(snap.effects.signature?.valueType).toBe("WorkerId");
    expect(snap.effects.signature?.errorTypes).toEqual(["NotCleared", "PayrollUnavailable"]);
    expect(snap.effects.signature?.requirementTypes).toEqual(["Payroll.enroll"]);
    expect(snap.effects.code).toContain("export const releaseToPayroll");
    expect(snap.effects.code).toContain("Schema.isPattern");

    expect(snap.whole.ok).toBe(true);
    expect(snap.whole.totalDiagnostics).toBe(0);
    expect(snap.whole.totalBlocks).toBe(5);
  });

  test("holding the program still while changing the prelude law produces a slot diagnostic", async () => {
    const initial = await analyzeLiterateDocument(homepageMarkdown);
    const prelude = initial.blocks[2]!.code;
    const mutated = spliceLiterateBlock(
      homepageMarkdown,
      2,
      prelude.replaceAll('"irs.w-4-2026"', '"irs.w-4-2027"'),
    );
    const next = await analyzeLiterateDocument(mutated);
    expect(next.programmable.ok).toBe(false);
    expect(next.programmable.programDiagnostics).toHaveLength(1);
    expect(next.programmable.programDiagnostics[0]?.message).toContain('"irs.w-4-2027"');
    // Line coordinate is remapped to the real .forma.md file
    expect(next.programmable.programDiagnostics[0]?.line).toBeGreaterThan(70);
  });

  test("empty assignee triggers :onboarding/empty-assignee and one-click :repair restores a clean document", async () => {
    const initial = await analyzeLiterateDocument(homepageMarkdown);
    const program = initial.blocks[3]!.code;
    const broken = spliceLiterateBlock(
      homepageMarkdown,
      3,
      program.replace('"employee"', '""'),
    );
    const brokenSnap = await analyzeLiterateDocument(broken);
    expect(brokenSnap.programmable.ok).toBe(false);
    const diag = brokenSnap.programmable.programDiagnostics[0];
    expect(diag?.code).toBe("onboarding/empty-assignee");
    expect(diag?.repairs).toHaveLength(1);
    expect(diag?.repairs[0]?.title).toContain("employee");

    const repaired = applyLiterateBlockRepair(broken, 3, diag!.repairs[0]!.plan);
    expect(repaired.ok).toBe(true);
    const fixedSnap = await analyzeLiterateDocument(repaired.markdown);
    expect(fixedSnap.programmable.ok).toBe(true);
    expect(fixedSnap.whole.ok).toBe(true);
  });

  test("dropping a capability in Chapter 4 catches the undeclared Payroll.enroll requirement", async () => {
    const initial = await analyzeLiterateDocument(homepageMarkdown);
    const effectBlock = initial.blocks[4]!.code;
    const broken = spliceLiterateBlock(
      homepageMarkdown,
      4,
      effectBlock.replace("[Payroll.enroll]", "[]"),
    );
    const brokenSnap = await analyzeLiterateDocument(broken);
    expect(brokenSnap.effects.ok).toBe(false);
    expect(brokenSnap.effects.diagnostics.length).toBeGreaterThan(0);
    expect(brokenSnap.effects.diagnostics[0]?.message).toContain("Payroll.enroll");
  });

  test("runLiterateEffect executes Chapter 4 via effect-runner in-process", async () => {
    const okRun = await runLiterateEffect(homepageMarkdown, true, "w-1042");
    expect(okRun.exit).toBe("success");
    if (okRun.exit === "success") {
      expect(okRun.value).toBe("w-1042");
      expect(okRun.logs).toContain("w-1042");
    }

    const blockedRun = await runLiterateEffect(homepageMarkdown, false, "w-1042");
    expect(blockedRun.exit).toBe("failure");
    if (blockedRun.exit === "failure") {
      expect(JSON.stringify(blockedRun.errors)).toContain("NotCleared");
    }
  });
});
