import { test, expect } from "@playwright/test";
import { file, openPdf } from "./helpers.js";

// No smooth scrolling: a click must not land while the page is still gliding to a sentence.
test.use({ reducedMotion: "reduce" });

test("the Choose a file button opens the file picker, and the sample button doesn't", async ({ page }) => {
  await page.goto("/");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("label.file-button")]);
  await chooser.setFiles(file("english-5-pages.pdf"));
  await expect(page.locator(".sentence").first()).toBeVisible();
  // The invisible file input must not sit on top of "Try a sample" (it did in Safari).
  let opened = false;
  page.on("filechooser", () => (opened = true));
  await page.click("#sample-btn-compact");
  await expect(page.locator("#book-title")).toHaveText("ReadAloud sample");
  expect(opened).toBe(false);
});

test("upload, play, pause and keyboard controls", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#controls")).toBeHidden(); // no player until a book is open
  await openPdf(page, file("english-5-pages.pdf"));
  await expect(page.locator("#controls")).toBeVisible();

  await page.click("#play-btn");
  await expect(page.locator("#play-btn")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".sentence.current")).toBeVisible();
  await page.click("#play-btn");
  await expect(page.locator("#play-btn")).toHaveAttribute("aria-pressed", "false");

  // Space plays and pauses, arrows move one sentence.
  await page.locator("body").focus();
  const id = () => page.locator(".sentence.current").getAttribute("data-id");
  const before = Number(await id());
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => Number(await id())).toBe(before + 1);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => Number(await id())).toBe(before);
  await page.keyboard.press("Space");
  await expect(page.locator("#play-btn")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Space");
  await expect(page.locator("#play-btn")).toHaveAttribute("aria-pressed", "false");
});

test("reopening the same PDF offers to continue where you stopped", async ({ page }) => {
  await page.goto("/");
  await openPdf(page, file("english-5-pages.pdf"));
  await page.locator("#page-3 .sentence").nth(2).click();
  await page.click("#play-btn"); // pause
  await expect(page.locator("#page-position")).toHaveText(/Page 3 of 5/);

  await page.reload();
  await openPdf(page, file("english-5-pages.pdf"));
  await expect(page.locator("#resume-prompt")).toBeVisible();
  await expect(page.locator("#resume-text")).toHaveText("Continue from page 3?");
  // The place is stored under the book's content hash, not its file name.
  const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("audiobook.progress.")));
  expect(keys.some((k) => /sha256:[0-9a-f]{64}$/.test(k))).toBe(true);
});

test("clear messages for files that can't be read", async ({ page }) => {
  await page.goto("/");
  await page.setInputFiles("#file-input", file("not-a-pdf.txt"));
  await expect(page.locator("#notice-title")).toHaveText("That file isn't a PDF");
  await page.setInputFiles("#file-input", file("broken.pdf"));
  await expect(page.locator("#notice-title")).toHaveText("This PDF looks damaged");
  await page.setInputFiles("#file-input", file("scanned-english.pdf"));
  await expect(page.locator("#ocr-panel")).toBeVisible();
  await expect(page.locator("#ocr-text")).toContainText("looks scanned");
});

test("reader settings: text size, sleep timer, theme", async ({ page }) => {
  await page.goto("/");
  await openPdf(page, file("english-5-pages.pdf"));
  await page.click("#text-larger");
  await expect(page.locator("#text-size-value")).toHaveText("110%");
  await page.selectOption("#sleep-select", "15");
  await expect(page.locator("#sleep-left")).toHaveText(/1[45]:\d\d left/);

  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const first = await theme();
  await page.click("#theme-toggle");
  expect(await theme()).not.toBe(first);
  await page.reload();
  expect(await theme()).not.toBe(first); // remembered
});
