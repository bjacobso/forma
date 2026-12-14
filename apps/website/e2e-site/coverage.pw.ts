import { expect, test } from "@playwright/test";

test("find, review and guard an expense decision without silently changing its source", async ({ page }) => {
  await page.goto("/playground/read?example=coverage");
  const explorer = page.getByRole("region", { name: "Specification coverage" });
  const button = (name: string) => explorer.getByRole("button", { name });
  const source = explorer.getByLabel("Policy source");
  const initial = await source.inputValue();
  await button("Check coverage").click();
  await expect(explorer.getByText("A $75.01 meal")).toBeVisible();
  await button("Keep this case").click();
  await expect(explorer.getByLabel("Proposed law")).toHaveValue(/7501/);
  await explorer.getByLabel("Proposed law").fill("");
  await expect(button("Add law and recheck")).toBeDisabled();
  await button("Dismiss").click();
  await expect(source).toHaveValue(initial);
  await button("Require approval above").click();
  await button("Add law and recheck").click();
  await expect(explorer.getByText(/Caught by meal-above-limit/)).toBeVisible();
  await button("Try changed source").click();
  await expect(explorer.getByText(/already fails a law/)).toBeVisible();
  await button("Restore previous source").click();
  await expect(explorer.getByText(/inputs per version/)).toBeVisible();
  await source.fill("(");
  await expect(explorer.getByText(/inputs per version/)).toHaveCount(0);
  await button("Check coverage").click();
  await expect(explorer.getByRole("alert")).toBeVisible();
});
