import { expect, test } from "@playwright/test";
import { resolve } from "node:path";

const screenshots = resolve(import.meta.dirname, "../../../.context");

for (const route of ["/effect", "/effect-ui", "/email"]) {
  test(`${route} embeds a live compiler and follows the docs theme`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("response", response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
    await page.goto(route);
    const frame = page.frameLocator(".fh-hero__demo iframe");
    await expect(frame.locator(".rd-check")).toContainText("Types check");
    await frame.getByRole("button", { name: "Introduce error" }).click();
    await expect(frame.locator(".cm-lintRange-error")).toBeVisible();
    await expect(frame.locator(".rd-check")).toContainText("1 error");
    const dark = await page.locator("html").evaluate(element => element.classList.contains("dark"));
    await page.getByRole("switch", { name: /Switch to (dark|light) theme/ }).click();
    await expect(frame.locator("html")).toHaveAttribute("data-theme", dark ? "light" : "dark");
    const reportedHeight = await frame.locator(".wb").evaluate(element => Math.ceil(element.getBoundingClientRect().height));
    await expect(page.locator(".fh-hero__demo iframe")).toHaveCSS("height", `${reportedHeight}px`);
    await page.locator(".fh-hero__demo iframe").screenshot({ path: `${screenshots}/${route === "/" ? "homepage" : `${route.slice(1)}-page`}-embed.png` });
    await page.screenshot({ path: `${screenshots}/${route === "/" ? "homepage" : `${route.slice(1)}-page`}.png`, fullPage: true });
    if (route === "/effect-ui") {
      await frame.getByRole("button", { name: "Reset", exact: true }).click();
      await expect(frame.locator(".rd-check")).toContainText("Types check");
      for (const theme of ["light", "dark"] as const) {
        const isDark = await page.locator("html").evaluate(element => element.classList.contains("dark"));
        if (isDark !== (theme === "dark")) await page.getByRole("switch", { name: /Switch to (dark|light) theme/ }).click();
        await expect(frame.locator("html")).toHaveAttribute("data-theme", theme);
        await page.screenshot({ path: `${screenshots}/effect-ui-${theme}.png`, fullPage: true });
      }
    }
    expect(errors).toEqual([]);
  });
}

test("/elm routes redirect permanently to /effect-ui", async ({ request }) => {
  for (const [from, to] of [
    ["/elm", "/effect-ui"],
    ["/elm/", "/effect-ui"],
    ["/elm/reference", "/effect-ui/reference"],
    ["/elm/reference/", "/effect-ui/reference"],
  ]) {
    const response = await request.get(from, { maxRedirects: 0 });
    expect(response.status()).toBe(301);
    expect(new URL(response.headers().location ?? "", "https://forma-lang.com").pathname).toBe(to);
  }
});

test("the homepage is a plain Markdown page that climbs Forma's own tools", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  // The wide embeds must not push the page sideways. (The site's nav bar overflows between 768px and 900px on every page.)
  for (const width of [320, 390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 950 });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Model your domain in a typed Lisp.");
  const targets = page.locator(".vp-code-group").first();
  await targets.getByText("Blood", { exact: true }).click();
  await expect(targets.getByText(/pub fn payable_hours/)).toBeVisible();
  await targets.getByText("Effect TypeScript", { exact: true }).click();
  await expect(targets.locator(".active").filter({ hasText: "payableHours" }).first()).toBeVisible();

  // 1. Read it: highlighted text, with no reader attached.
  const read = page.locator("div[class*='language-']").filter({ hasText: "requirement tax-withholding" }).first();
  await expect(read).toBeVisible();
  await expect(read.locator(".forma-block")).toHaveCount(0);

  // 2. See the source: this page's own Markdown, including the import above it.
  const raw = page.locator("div.language-md");
  await expect(raw).toContainText("## 1. A program in a domain language");
  await expect(raw).toContainText("<<< @/snippets/home/account.lisp{lisp fragment}");

  // 3. Hover it: the bare reader checks the block.
  const blocks = page.locator(".forma-block");
  await expect(blocks).toHaveCount(3);
  for (const block of [blocks.nth(0), blocks.nth(1)]) {
    await block.scrollIntoViewIfNeeded();
    await expect(block).toHaveClass(/live/);
    await expect(block.locator(".forma-block__live")).toContainText("Types check");
  }

  // 4. Inspect it: the framed reader names the file and offers its inspector.
  await blocks.nth(2).scrollIntoViewIfNeeded();
  await expect(blocks.nth(2)).toHaveClass(/live/);
  await expect(blocks.nth(2).locator(".forma-block__live")).toContainText("payroll.lisp");
  await expect(blocks.nth(2).locator(".forma-block__live")).toContainText("Open in the reader");

  // 5. Change the language: the two-file playground opens on the staffing library.
  const playground = page.frameLocator('iframe[title="A compliance library and an account in the playground"]');
  await expect(playground.locator(".rd-check")).toContainText("Types check");
  await expect(playground.getByRole("textbox", { name: "Forma source", exact: true })).toContainText("requirement tax-withholding");
  await playground.getByRole("button", { name: "Introduce error", exact: true }).click();
  await expect(playground.locator(".rd-check")).toContainText("1 error");
  const frame = page.locator('iframe[title="A compliance library and an account in the playground"]');
  expect((await frame.boundingBox())!.height).toBeLessThan(1500);

  // 6. Watch the checker: the workbench opens on the payroll release.
  const workbench = page.frameLocator('iframe[title="The payroll release in the workbench — payroll.lisp"]');
  await expect(workbench.getByRole("button", { name: "Payroll release" })).toHaveAttribute("aria-pressed", "true");
  await expect(workbench.locator("body")).toContainText("Types check");

  expect(errors).toEqual([]);
});

test("the production worker serves cold embed and full-page workbench routes", async ({ page }) => {
  await page.goto("/playground/live/orders");
  await expect(page.locator(".rd-check")).toContainText("Types check");
  await page.reload();
  await expect(page.locator(".rd-check")).toContainText("Types check");
  await page.goto("/playground/embed/contracts?broken=1");
  await expect(page.locator(".rd-check")).toContainText("1 error");
  await expect(page.locator(".cm-lintRange-error")).toBeVisible();
});
