import { expect, test } from "@playwright/test";

test("ask, review, rerun and inspect a synthesized rule", async ({ page }) => {
  await page.goto("/playground/read?example=lab");
  const click = (name: string) => page.getByRole("button", { name, exact: true }).click();
  await click("Find candidates");
  await expect(page.getByText("Does a $75.01 meal need a manager?")).toBeVisible();
  await click("Yes");
  await expect(page.getByLabel("Proposed law for this case")).toHaveValue(/7501/);
  await click("Accept and rerun");
  await expect(page.getByText("One sampled candidate")).toBeVisible();
  await click("Inspect coverage");
  await expect(page.getByLabel("Policy source")).toHaveValue(/keep-case-3/);
  await click("Check coverage");
  await expect(page.getByText(/inputs per version/)).toBeVisible();
  await page.getByText("Return to search", { exact: false }).click();
  await click("Undo last answer");
  await click("No");
  await click("Accept and rerun");
  await expect(page.getByText("Does a $100.00 meal need a manager?")).toBeVisible();
  await page.getByLabel("Limits").fill("ten");
  await expect(page.getByText("The candidates disagree")).toHaveCount(0);
  await click("Find candidates");
  await expect(page.getByRole("alert")).toContainText("integer thresholds");
});
