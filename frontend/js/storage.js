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

export function loadProgress(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) || null;
  } catch {
    return null;
  }
}

// progress: { index, rate, voices: { [lang]: voiceName } }
export function saveProgress(key, progress) {
  try {
    localStorage.setItem(key, JSON.stringify({ ...progress, savedAt: Date.now() }));
  } catch {
    // ignore: progress just won't be remembered
  }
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
