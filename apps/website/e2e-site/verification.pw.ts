import { expect, test } from "@playwright/test";

test("expense laws link to source, disclose evidence and replay the changed boundary", async ({ page }) => {
  await page.goto("/playground/read?example=verification");
  const explorer = page.getByRole("region", { name: "Expense verification" });
  const replay = explorer.getByRole("button", { name: /Replay/ });
  await expect(explorer.getByText("Proof checked")).toBeVisible();
  await replay.click();
  await expect(explorer.getByText("No manager required", { exact: true })).toBeVisible();
  await explorer.getByRole("button", { name: /Changed/ }).click();
  await expect(explorer.getByText("Counterexample", { exact: true })).toBeVisible();
  await expect(explorer.getByText("Inconclusive")).toBeVisible();
  await expect(explorer.getByText("No manager required", { exact: true })).toHaveCount(0);
  await replay.click();
  await expect(explorer.getByText("Manager required", { exact: true })).toBeVisible();
  await explorer.getByRole("button", { name: /Every expense/ }).click();
  await expect(explorer.locator(".selected").first()).toContainText("large-expense");
  await explorer.getByText("Proof checked").click();
  await expect(explorer.getByText(/theorem formaLaw/)).toBeVisible();
  await page.goBack();
  await expect(explorer.getByText("Counterexample", { exact: true })).toBeVisible();
});

test("live comparison replays the solver witness and links both revisions to the meal law", async ({ page }) => {
  await page.goto("/playground/read?example=verification&law=large-expense");
  const live = page.getByRole("article", { name: "Live revision comparison" });
  await live.getByRole("button", { name: /Compare revisions/ }).click();
  await expect(live.getByText("One of three meals changes the decision")).toBeVisible({ timeout: 20000 });
  await expect(live.getByText("Agrees")).toHaveCount(2);
  await expect(live.getByText("Differs")).toBeVisible();
  await live.getByRole("button", { name: /Candidate/ }).click();
  await expect(page).toHaveURL(/revision=changed&law=within-meal-limit/);
  await expect(live.getByText("Approval required at $75.00")).toBeVisible();
  await live.getByText("Trace the evidence").click();
  await expect(live.locator("dd")).toHaveCount(6);
  await expect(live.locator("dd").last()).toHaveText(/^cmp:v1:[a-f0-9]{64}$/);
  await page.setViewportSize({width: 375, height: 800});
  await live.getByRole("button", { name: /Base/ }).click();
  await expect(page).toHaveURL(/revision=original/);
  expect(await live.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});
