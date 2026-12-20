const SETTINGS_KEY = "audiobook.settings";

// localStorage can be missing or blocked (private mode), so never let it break the app.
export function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
  } catch {
    return {};
  }
}

// Merges the given values into the saved settings.
export function saveSettings(changes) {
  const settings = { ...loadSettings(), ...changes };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore: the setting just won't be remembered
  }
  return settings;
}

// ---------- Per-book progress ----------

const PROGRESS_PREFIX = "audiobook.progress.";

// The same PDF opened again gets the same key: file name + size + page count.
export function bookKey(file, pageCount) {
  return `${PROGRESS_PREFIX}${file.name}|${file.size}|${pageCount}`;
}

export function removeProgress(key) {
  try {
    localStorage.removeItem(key);
  } catch {
    // nothing to remove
  }
}

// Forgets every reading position kept in this browser (after deleting the account).
export function clearAllProgress() {
  try {
    for (const key of Object.keys(localStorage)) if (key.startsWith(PROGRESS_PREFIX)) localStorage.removeItem(key);
  } catch {
    // storage blocked
  }
}

export function loadProgress(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) || null;
  } catch {
    return null;
  }
}

// progress: { index, page, title, pageCount, rate, voices: { [lang]: voiceName }, naturalVoiceName }
export function saveProgress(key, progress) {
  try {
    localStorage.setItem(key, JSON.stringify({ ...progress, savedAt: Date.now() }));
  } catch {
    // ignore: progress just won't be remembered
  }
}

// The account's name for a book: the key without the local prefix ("name|size|pageCount").
export const accountKey = (key) => key.slice(PROGRESS_PREFIX.length);

// A position in the shape the account server stores.
// The local storage key for a book identified by its content hash ("sha256:...").
export const hashKey = (hash) => PROGRESS_PREFIX + hash;

// Older positions were keyed "name|size|pageCount"; newer ones by content hash, with the
// title and page count saved alongside.
export function toAccountProgress(key, progress) {
  const parts = accountKey(key).split("|");
  const legacyPageCount = Number(parts.pop()) || 0;
  parts.pop(); // size
  return {
    key: accountKey(key),
    title: String(progress.title || parts.join("|") || "Untitled").slice(0, 300),
    pageCount: progress.pageCount ?? legacyPageCount,
    page: progress.page ?? 0,
    index: progress.index ?? 0,
    rate: Math.min(Math.max(Number(progress.rate) || 1, 0.5), 2),
    voices: progress.voices ?? {},
    naturalVoiceName: progress.naturalVoiceName ?? null,
    savedAt: progress.savedAt ?? Date.now(),
  };
}

// Every position saved in this browser, so they can join an account on sign-in.
export function allLocalProgress() {
  const books = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PROGRESS_PREFIX)) continue;
      const progress = loadProgress(key);
      if (progress) books.push(toAccountProgress(key, progress));
    }
  } catch {
    // storage blocked: nothing to bring along
  }
  return books;
}

// ---------- Recognized (OCR) text, so a scanned book isn't recognized twice ----------

const OCR_PREFIX = "audiobook.ocr.";

// Returns { language, pages: { [pageNumber]: text } } or null.
export function loadOcrText(key) {
  try {
    return JSON.parse(localStorage.getItem(OCR_PREFIX + key)) || null;
  } catch {
    return null;
  }
}

export function saveOcrText(key, ocr) {
  try {
    localStorage.setItem(OCR_PREFIX + key, JSON.stringify(ocr));
  } catch {
    // too big for localStorage or blocked: the book will just need OCR again next time
  }
}
