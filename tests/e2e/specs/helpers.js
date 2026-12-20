import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.resolve(here, "../../..");
export const file = (name) => path.join(repo, "samples", name);
export const SAMPLE = path.join(repo, "frontend/samples/sample.pdf");

// A fresh address for each test account (example.com is allowed by tests/compose.e2e.yaml).
export const newEmail = (tag) => `e2e-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

export async function openPdf(page, pdfPath) {
  await page.setInputFiles("#file-input", pdfPath);
  await page.locator(".sentence").first().waitFor();
}

export async function signUp(page, email, password, name = "Tester") {
  await page.click("#sign-up-btn");
  await page.fill("#auth-name", name);
  await page.fill("#auth-email", email);
  await page.fill("#auth-password", password);
  await page.click("#auth-submit");
  await page.locator("#user-menu").waitFor();
}

export async function signIn(page, email, password) {
  await page.click("#sign-in-btn");
  await page.fill("#auth-email", email);
  await page.fill("#auth-password", password);
  await page.click("#auth-submit");
  await page.locator("#user-menu").waitFor();
}

// Without email set up, the backend writes reset links to its log; read the newest one.
export function latestResetToken() {
  const command = process.env.RESET_LOGS_CMD || "docker compose logs backend --no-color --tail 300";
  const logs = execSync(command, { cwd: repo, encoding: "utf8" });
  const tokens = [...logs.matchAll(/\?reset=([A-Za-z0-9_-]{20,})/g)].map((m) => m[1]);
  return tokens.at(-1);
}
