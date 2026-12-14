import { expect, test } from "@playwright/test";

test.describe("Verified ledger explorer and decision lab", () => {
  test("renders headline 1-cent loss, live-vs-recorded separation, interactive replay, invalidation, and keyboard navigation", async ({
    page,
  }) => {
    await page.goto("/playground/read?example=ledger");

    const explorer = page.getByRole("region", { name: "Verified ledger transfer explorer" });
    await expect(explorer).toBeVisible();

    // Headline 1-cent loss & before/after balances (0, 1) vs (0, 0)
    await expect(explorer.getByText(/1-cent loss on M1/i)).toBeVisible();
    await expect(explorer.getByText("(0, 1)").first()).toBeVisible();
    await expect(explorer.getByText("(0, 0)").first()).toBeVisible();
    await expect(explorer.getByText(/50 of 350 cases/i)).toBeVisible();

    // Clear separation: live browser replay vs recorded native run with evidence hash
    await expect(explorer.getByText("Live browser replay", { exact: true })).toBeVisible();
    await expect(explorer.getByTestId("recorded-badge")).toContainText("Recorded native run (Z3 5.5.0 · Lean 4.36.0)");
    await expect(explorer.getByText("Not a live browser proof")).toBeVisible();
    await expect(explorer.getByTestId("evidence-hash")).toContainText("sha256:b96103b3");

    // Interactive live browser replay on (1, 0, 1, false)
    const liveResult = explorer.getByTestId("live-replay-result");
    await expect(liveResult).toContainText("Success");
    await expect(liveResult).toContainText("(0, 0)");
    await expect(liveResult).toContainText("-1 cent (L2 violated)");

    // Switch to Base revision and confirm conserved (0, 1)
    await explorer.getByRole("button", { name: "Base", exact: true }).click();
    await expect(liveResult).toContainText("(0, 1)");
    await expect(liveResult).toContainText("0 (conserved)");

    // Trigger boundary rejection
    await explorer.getByRole("button", { name: /Boundary reject/ }).click();
    await expect(liveResult).toContainText("BoundaryDiagnostic");
    await expect(liveResult).toContainText("outside admitted domain");

    // Restore valid input and test cancellation / unknown state
    await explorer.getByRole("button", { name: /First failing/ }).click();
    await expect(liveResult).toContainText("Success");
    await explorer.getByRole("button", { name: /Cancel/ }).click();
    await expect(liveResult).toContainText("Cancelled · Unknown");

    // Keyboard navigation across on-demand inspection tabs
    const postingsTab = explorer.getByRole("tab", { name: "Postings & host trace" });
    const lawsTab = explorer.getByRole("tab", { name: "Laws L1–L5 & evidence" });
    const sourceTab = explorer.getByRole("tab", { name: "Source & repair patch" });
    const assumptionsTab = explorer.getByRole("tab", { name: "Assumptions & limits" });

    await postingsTab.focus();
    await expect(postingsTab).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowRight");
    await expect(lawsTab).toHaveAttribute("aria-selected", "true");
    await expect(explorer.getByText("Replayed counterexample").first()).toBeVisible();
    await expect(explorer.getByText("Unknown / inconclusive").first()).toBeVisible();

    await page.keyboard.press("ArrowRight");
    await expect(sourceTab).toHaveAttribute("aria-selected", "true");

    // Editing source invalidates recorded native evidence ("Stale") and resetting restores it
    const scratchpad = explorer.getByLabel("Transition source scratchpad");
    const originalSource = await scratchpad.inputValue();
    await scratchpad.fill(originalSource + "\n; local edit");
    await expect(explorer.getByTestId("stale-banner")).toContainText(
      "Stale — source edited locally (recorded native evidence invalidated)",
    );

    await explorer.getByTestId("stale-banner").getByRole("button", { name: "Reset to recorded source" }).click();
    await expect(explorer.getByTestId("stale-banner")).toHaveCount(0);
    await expect(explorer.getByTestId("recorded-badge")).toContainText("Recorded native run");

    // Navigate to Assumptions & limits tab via keyboard
    await sourceTab.focus();
    await page.keyboard.press("ArrowRight");
    await expect(assumptionsTab).toHaveAttribute("aria-selected", "true");
    await expect(explorer.getByText(/trusted, not mechanically proved/i)).toBeVisible();
  });

  test("fits mobile viewport (375x812) without horizontal overflow", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/playground/read?example=ledger");

    const explorer = page.getByRole("region", { name: "Verified ledger transfer explorer" });
    await expect(explorer).toBeVisible();

    const overflow = await page.evaluate(() => {
      return document.documentElement.scrollWidth - document.documentElement.clientWidth;
    });
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test("DecisionLab labels a unique sampled survivor as 'One sampled candidate'", async ({ page }) => {
    await page.goto("/playground/read?example=lab");
    const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
    await click("Find candidates");
    await expect(page.getByText("Does a $75.01 meal need a manager?")).toBeVisible();
    await click("Yes");
    await expect(page.getByLabel("Proposed law for this case")).toHaveValue(/7501/);
    await click("Accept and rerun");
    await expect(page.getByText("One sampled candidate")).toBeVisible();
    await expect(page.getByText("One candidate remains")).toHaveCount(0);
  });
});
