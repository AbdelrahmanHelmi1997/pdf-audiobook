import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { file, openPdf } from "./helpers.js";

const WIDTHS = [375, 768, 1280];
const axe = (page) => new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"]).analyze();

for (const theme of ["light", "dark"]) {
  test(`no axe violations, ${theme} theme: home, reading view, dialogs`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.goto("/");
    expect((await axe(page)).violations).toEqual([]);
    await page.click("#sign-up-btn");
    expect((await axe(page)).violations).toEqual([]);
    await page.keyboard.press("Escape");
    await openPdf(page, file("english-5-pages.pdf"));
    expect((await axe(page)).violations).toEqual([]);
  });
}

for (const width of WIDTHS) {
  test(`layout at ${width}px: no horizontal scroll, nothing hidden behind the player`, async ({ page }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto("/");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await openPdf(page, file("english-5-pages.pdf"));
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    const covered = await page.evaluate(() => {
      const last = [...document.querySelectorAll(".sentence")].at(-1).getBoundingClientRect();
      return last.bottom > document.querySelector("#controls").getBoundingClientRect().top;
    });
    expect(covered).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

test("everything works from the keyboard: skip link, focus is visible", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", "Safari skips links and buttons on Tab unless the user turns that on");
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(page.locator(".skip-link")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#main")).toBeFocused();
  // Tab reaches the sample button, and its focus ring shows.
  for (let i = 0; i < 12 && !(await page.locator("#sample-btn").evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
  await expect(page.locator("#sample-btn")).toBeFocused();
  const outline = await page.locator("#sample-btn").evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outline).not.toBe("none");
  await page.keyboard.press("Enter");
  await expect(page.locator("#play-btn")).toHaveAttribute("aria-pressed", "true");
});
