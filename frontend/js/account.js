// Accounts: sign in, create an account, and keep each book's reading position on the server
// so it follows the listener to any device. Only the position is sent (book name, size,
// page count, page and sentence reached, speed, voices), never the PDF.
//
// When the site runs without the backend (a plain static server), accounts are simply
// unavailable and everything keeps working from this browser's own storage.

const SYNC_DELAY = 2000; // ms; positions change every sentence, so sends are batched

let user = null; // { email, name } when signed in
let available = false; // the server has accounts
let shelf = []; // this user's books, newest first: { key, title, pageCount, page, index, savedAt, ... }
const listeners = new Set();
const pending = new Map(); // key -> progress waiting to be sent
let timer = null;

export class AccountError extends Error {}

async function api(path, { method = "GET", body, keepalive = false } = {}) {
  let response;
  try {
    response = await fetch(`api/${path}`, {
      method,
      credentials: "same-origin",
      keepalive,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new AccountError("Can't reach the server. Check your connection and try again.");
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = typeof data?.detail === "string" ? data.detail : null;
    const error = new AccountError(detail || friendlyError(response.status, data));
    error.status = response.status;
    throw error;
  }
  return data;
}

// FastAPI's validation errors are lists; turn the common ones into plain words.
function friendlyError(status, data) {
  if (status === 422 && Array.isArray(data?.detail)) {
    const field = data.detail[0]?.loc?.at(-1);
    if (field === "password" || field === "new") return "Passwords need at least 8 characters.";
    if (field === "email") return "Please enter your email address.";
    if (field === "name") return "That name is too long.";
  }
  if (status === 404) return "Accounts aren't available on this server.";
  return "Something went wrong. Please try again.";
}

function notify() {
  for (const fn of listeners) fn({ user, available, shelf });
}

export const onAccountChange = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const currentUser = () => user;
export const accountsAvailable = () => available;
export const getShelf = () => shelf;
export const shelfEntry = (key) => shelf.find((b) => b.key === key) || null;

// Called once at start: are accounts offered here, and is someone already signed in?
export async function initAccount() {
  try {
    ({ user } = await api("auth/me"));
    available = true; // the server answered: accounts exist here
    await refreshShelf();
  } catch {
    available = false; // a plain static server, or offline
    user = null;
  }
  notify();
}

export async function refreshShelf() {
  if (!user) return;
  try {
    shelf = await api("books");
  } catch (err) {
    if (err.status === 401) user = null;
  }
  notify();
}

async function signedIn(newUser, localBooks) {
  user = newUser;
  available = true;
  // Positions saved in this browser before signing in join the account.
  await Promise.allSettled(localBooks.map((p) => api("books/progress", { method: "PUT", body: p })));
  await refreshShelf();
}

export async function signIn(email, password, localBooks = []) {
  await signedIn(await api("auth/login", { method: "POST", body: { email, password } }), localBooks);
}

export async function createAccount(name, email, password, localBooks = []) {
  await signedIn(await api("auth/register", { method: "POST", body: { name, email, password } }), localBooks);
}

export async function signOut() {
  await flushProgress();
  try {
    await api("auth/logout", { method: "POST" });
  } finally {
    user = null;
    shelf = [];
    notify();
  }
}

// For the sign-up form: { taken, problem, suggestion } for this address.
export async function checkEmail(email) {
  return api("auth/check-email", { method: "POST", body: { email } });
}

// Always "ok", whether or not the email has an account.
export async function forgotPassword(email) {
  await api("auth/forgot", { method: "POST", body: { email } });
}

export async function resetPassword(token, password) {
  user = await api("auth/reset", { method: "POST", body: { token, password } });
  available = true;
  await refreshShelf();
}

export async function changePassword(current, next) {
  await api("auth/password", { method: "POST", body: { current, new: next } });
}

export async function deleteAccount(password) {
  pending.clear();
  await api("auth/delete", { method: "POST", body: { password } });
  user = null;
  shelf = [];
  notify();
}

export async function forgetBook(key) {
  await api(`books/progress?key=${encodeURIComponent(key)}`, { method: "DELETE" });
  shelf = shelf.filter((b) => b.key !== key);
  notify();
}

// Queues a position to be saved to the account (batched; the newest per book wins).
export function syncProgress(progress) {
  if (!user) return;
  pending.set(progress.key, progress);
  // Keep the shelf in step locally, so it is right even before the server answers.
  shelf = [progress, ...shelf.filter((b) => b.key !== progress.key)];
  clearTimeout(timer);
  timer = setTimeout(flushProgress, SYNC_DELAY);
}

export async function flushProgress({ keepalive = false } = {}) {
  clearTimeout(timer);
  if (!user || pending.size === 0) return;
  const batch = [...pending.values()];
  pending.clear();
  await Promise.allSettled(batch.map((p) => api("books/progress", { method: "PUT", body: p, keepalive })));
  if (!keepalive) notify(); // the shelf shows the new page
}

// Don't lose the last few seconds when the tab is closed or hidden.
addEventListener("pagehide", () => flushProgress({ keepalive: true }));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushProgress({ keepalive: true });
});
