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

test("the homepage renders as a live literate Markdown document with progressive Forma primitives", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => { if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });

  await page.goto("/");
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    const heading = page.locator("#hero-title");
    expect(await heading.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
    const bounds = await heading.boundingBox();
    const copy = await page.locator(".fh-hero__copy").boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(copy!.x + copy!.width + 1);
  }
  await page.setViewportSize({ width: 1440, height: 950 });

  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Onboarding rules are programs. Check them before they run.");
  await expect(page.locator(".fh-hero").getByRole("link", { name: "Build a domain language", exact: true })).toHaveAttribute("href", "/playground/custom");
  await expect(page.locator(".fh-hero").getByRole("link", { name: "Explore the Lisp typechecker", exact: true })).toHaveAttribute("href", "/playground/live/inference");

  // Wait for browser literate engine to check all 5 forma fences
  const controls = page.getByRole("region", { name: "Literate document controls" });
  await expect(controls).toContainText("5 fences · 0 errors");

  // Chapter I: live evaluation + shared scope flowing to Chapter II
  const ch1 = page.locator("#chapter-syntax");
  const ch2 = page.locator("#chapter-types");
  await expect(ch1.locator(".lh-kv__val")).toHaveText("2");
  await ch1.getByRole("button", { name: "Set reminder-limit → 5" }).click();
  await expect(ch1.locator(".lh-kv__val")).toHaveText("4");
  await expect(ch2).toContainText(":remaining 4");
  await ch1.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(ch1.locator(".lh-kv__val")).toHaveText("2");

  // Chapter II: HM inference & Break it diagnostic
  await expect(ch2).toContainText("Types check");
  await ch2.getByRole("button", { name: "Break it", exact: true }).click();
  await expect(ch2.locator(".lh-diag")).toBeVisible();
  await ch2.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(ch2).toContainText("Types check");

  // Chapter III: Hold the program fixed, switch Permissive / Strict / Strict + Repairs, then apply one-click repair
  const ch3 = page.locator("#chapter-forms");
  await expect(ch3).toContainText('"kind": "Requirement"');
  await ch3.getByRole("button", { name: "Retire the 2026 W-4", exact: true }).click();
  await expect(ch3.locator(".lh-diag")).toContainText('"irs.w-4-2027"');
  await ch3.getByRole("button", { name: "Untyped keys", exact: true }).click();
  await expect(ch3).toContainText('"kind": "Requirement"');

  await ch3.getByRole("button", { name: "Clear an assignee", exact: true }).click();
  await expect(ch3.locator(".lh-diag")).toContainText("onboarding/empty-assignee");
  await ch3.getByRole("button", { name: /Apply repair · safe:/ }).click();
  await expect(ch3).toContainText("Account checks");
  await expect(ch3).toContainText('"assignee": "employee"');

  // Chapter IV: Effects, live Effect 4 TypeScript, and in-process Effect Runner
  const ch4 = page.locator("#chapter-effects");
  await expect(ch4).toContainText("export const releaseToPayroll");
  await ch4.getByRole("button", { name: "Run (cleared)", exact: true }).click();
  await expect(ch4.locator(".lh-run-box")).toContainText("exit: success");
  await expect(ch4.locator(".lh-run-box")).toContainText("w-1042");
  await ch4.getByRole("button", { name: "Run (blocked)", exact: true }).click();
  await expect(ch4.locator(".lh-run-box")).toContainText("exit: failure");
  await expect(ch4.locator(".lh-run-box")).toContainText("NotCleared");
  await ch4.getByRole("button", { name: "Drop [Payroll.enroll]", exact: true }).click();
  await expect(ch4.locator(".lh-diag")).toContainText("Payroll.enroll");
  await ch4.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(ch4).toContainText("export const releaseToPayroll");

  // Chapter V: Compiled artifact drawer & raw .md toggle
  const ch5 = page.locator("#chapter-whole");
  await ch5.locator("summary").click();
  await expect(ch5).toContainText("index.md:");
  await expect(ch5).toContainText('"document": "index.md"');
  await controls.getByRole("button", { name: "View raw .md", exact: true }).click();
  const raw = page.getByRole("region", { name: "Raw literate Markdown source" });
  await expect(raw).toBeVisible();
  await expect(raw).toContainText("```forma");
  await controls.getByRole("button", { name: "Rendered document", exact: true }).click();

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
