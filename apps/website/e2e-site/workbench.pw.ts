import { expect, test } from "@playwright/test";

test("the site does not link to the structural workbench", async ({ page }) => {
  for (const path of ["/", "/authoring", "/workbench-embeds", "/playground/demo"]) {
    await page.goto(path);
    await expect(page.locator('a[href="/workbench"], a[href^="/workbench/demo"]')).toHaveCount(0);
  }
});
