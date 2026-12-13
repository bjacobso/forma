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
