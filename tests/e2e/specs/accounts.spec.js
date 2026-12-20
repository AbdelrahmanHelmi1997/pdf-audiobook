import { test, expect } from "@playwright/test";
import { file, openPdf, newEmail, signUp, signIn, latestResetToken } from "./helpers.js";

// One account goes through its whole life: sign up, sync to a second browser, sign out,
// reset the password, delete. Runs once (Chromium); the flows are plain HTTP and forms.
test.describe.configure({ mode: "serial" });

test("accounts: sign up, sync across two browsers, sign out, reset password, delete", async ({ browser, browserName }) => {
  test.skip(browserName !== "chromium", "one full account lifecycle is enough");
  const email = newEmail("life");
  const password = "first password 1";

  // Browser A: sign up with inline validation, read to page 3.
  const a = await (await browser.newContext()).newPage();
  await a.goto("/");
  await a.click("#sign-up-btn");
  await a.fill("#auth-email", "not-an-email");
  await a.fill("#auth-password", "short");
  await a.click("#auth-submit");
  await expect(a.locator("#auth-error")).not.toBeEmpty();
  await a.click("#auth-close");
  await signUp(a, email, password, "Sara");
  await expect(a.locator("#shelf-empty")).toBeVisible();
  await openPdf(a, file("english-5-pages.pdf"));
  await a.locator("#page-3 .sentence").nth(1).click();
  await a.click("#play-btn");
  await expect.poll(async () => (await a.evaluate(() => fetch("api/books").then((r) => r.json())))[0]?.page, { timeout: 10_000 }).toBe(3);

  // Duplicate email is refused, inline.
  const dup = await (await browser.newContext()).newPage();
  await dup.goto("/");
  await dup.click("#sign-up-btn");
  await dup.fill("#auth-email", email);
  await dup.press("#auth-email", "Tab");
  await expect(dup.locator("#auth-error")).toHaveText(/already an account/);

  // Browser B: sign in, the book is on the shelf at page 3, and the same file continues there.
  const b = await (await browser.newContext()).newPage();
  await b.goto("/");
  await signIn(b, email, password);
  await expect(b.locator(".book-meta")).toHaveText(/Page 3 of 5/);
  await openPdf(b, file("english-5-pages.pdf"));
  await expect(b.locator("#resume-text")).toHaveText("Continue from page 3?");

  // Sign out reloads into a signed-out page.
  await b.click("#sign-out-btn");
  await expect(b.locator("#sign-in-btn")).toBeVisible();
  await expect(b.locator("#shelf")).toBeHidden();

  // Forgotten password: request a link, open it, choose a new password.
  await b.click("#sign-in-btn");
  await b.click("#forgot-btn");
  await b.fill("#auth-email", email);
  await b.click("#auth-submit");
  await expect(b.locator("#auth-done")).toContainText("on its way");
  const token = latestResetToken();
  expect(token).toBeTruthy();
  await b.goto(`/?reset=${token}`);
  await expect(b.locator("#auth-title")).toHaveText("Choose a new password");
  await b.fill("#auth-password", "second password 2");
  await b.click("#auth-submit");
  await expect(b.locator("#user-menu")).toBeVisible();
  // The old password no longer works, and the link can't be used twice.
  const old = await b.evaluate((e) => fetch("api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: e, password: "first password 1" }) }).then((r) => r.status), email);
  expect(old).toBe(401);
  const again = await b.evaluate((t) => fetch("api/auth/reset", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: t, password: "third password 3" }) }).then((r) => r.status), token);
  expect(again).toBe(400);

  // Delete the account: everything goes, including this browser's saved places.
  b.on("dialog", (d) => d.accept());
  await b.click("#account-btn");
  await b.fill("#delete-password", "second password 2");
  await b.click("#delete-submit");
  await expect(b.locator("#sign-in-btn")).toBeVisible();
  const status = await b.evaluate((e) => fetch("api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: e, password: "second password 2" }) }).then((r) => r.status), email);
  expect(status).toBe(401);
  expect(await b.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("audiobook.progress.")).length)).toBe(0);
});
