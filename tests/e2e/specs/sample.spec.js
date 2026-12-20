import { test, expect } from "@playwright/test";

test("the sample starts speaking within 2 seconds of the click, with no upload or account", async ({ page }) => {
  await page.goto("/");
  await page.hover("#sample-btn"); // like a real visitor, the pointer arrives first
  const started = Date.now();
  const firstAudio = page.waitForResponse((r) => r.url().endsWith("/api/tts") && r.ok());
  await page.click("#sample-btn");
  await expect(page.locator("#play-btn")).toHaveAttribute("aria-pressed", "true");
  await firstAudio;
  expect(Date.now() - started).toBeLessThan(2000);
  await expect(page.locator(".sentence.current")).toBeVisible();
  await expect(page.locator("#book-title")).toHaveText("ReadAloud sample");
});

test("Arabic works end to end: right-to-left page, Arabic chip, Arabic font", async ({ page }) => {
  await page.goto("/");
  await page.click("#sample-btn");
  await expect(page.locator("#play-btn")).toHaveAttribute("aria-pressed", "true");
  await page.click("#play-btn"); // pause

  const arabicPage = page.locator("article.page[lang='ar']");
  await expect(arabicPage).toHaveAttribute("dir", "rtl");
  const arabic = arabicPage.locator(".sentence").first();
  await expect(arabic).toHaveText(/العربية/);
  await arabic.click(); // reads from here
  await expect(page.locator("#lang-chip")).toHaveText("AR");
  await expect(arabic).toHaveClass(/current/);
  expect(await arabic.evaluate((el) => getComputedStyle(el).fontFamily)).toContain("Amiri");
  // The mixed page's English line keeps its own direction and language.
  const english = arabicPage.locator(".sentence[lang='en']").first();
  await expect(english).toHaveAttribute("dir", "ltr");
});
