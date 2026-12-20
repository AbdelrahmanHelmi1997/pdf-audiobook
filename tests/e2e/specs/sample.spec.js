import { test, expect } from "@playwright/test";

// The target is 2 seconds. Shared CI machines run the small model on slow CPUs, so CI sets
// its own limit (SAMPLE_START_BUDGET_MS, see .github/workflows/e2e.yml).
const BUDGET = Number(process.env.SAMPLE_START_BUDGET_MS) || 2000;

test(`the sample starts speaking within ${BUDGET / 1000} seconds of the click, with no upload or account`, async ({ page }) => {
  await page.goto("/");
  await page.hover("#sample-btn"); // like a real visitor, the pointer arrives first
  const started = Date.now();
  const firstAudio = page.waitForResponse((r) => r.url().endsWith("/api/tts") && r.ok());
  await page.click("#sample-btn");
  await expect(page.locator("#play-btn")).toHaveAttribute("aria-pressed", "true");
  await firstAudio;
  expect(Date.now() - started).toBeLessThan(BUDGET);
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
  expect(await arabic.evaluate((el) => getComputedStyle(el).fontFamily)).toContain("Amiri");

  // Clicking reads from there: right after the click it is the current sentence and the
  // player says Arabic. (Checked at once: a machine with no Arabic voice moves on quickly.)
  const atClick = await arabic.evaluate((el) => {
    el.click();
    return { current: el.classList.contains("current"), chip: document.querySelector("#lang-chip").textContent };
  });
  expect(atClick).toEqual({ current: true, chip: "AR" });

  // Without an Arabic voice on the device, the app says so instead of failing silently.
  const hasArabicVoice = await page.evaluate(() => (globalThis.speechSynthesis?.getVoices() || []).some((v) => v.lang.toLowerCase().startsWith("ar")));
  if (!hasArabicVoice) await expect(page.locator("#voice-note")).toContainText("Arabic");
  // The mixed page's English line keeps its own direction and language.
  const english = arabicPage.locator(".sentence[lang='en']").first();
  await expect(english).toHaveAttribute("dir", "ltr");
});
