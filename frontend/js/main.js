// pdf.js (~470 KB) and the text recognizer are loaded when first needed, not with the page.
const loadPdf = () => import("./pdf.js");
import { looksReversedArabic } from "./text.js";
import { processPagesInBackground, forEachInSlices } from "./background.js";
import { contentHash } from "./hash.js";
import { track } from "./telemetry.js";
import { createPlayer } from "./player.js";
import { createBrowserSpeech } from "./browser-speech.js";
import { createKokoroEngine, NATURAL_VOICES } from "./kokoro.js";
import {
  loadSettings, saveSettings, bookKey, loadProgress, saveProgress, loadOcrText, saveOcrText,
  accountKey, toAccountProgress, allLocalProgress, hashKey, removeProgress, clearAllProgress,
} from "./storage.js";
import {
  initAccount, onAccountChange, currentUser, shelfEntry, syncProgress, signIn, createAccount, signOut, forgetBook,
  getShelf, changePassword, deleteAccount, checkEmail, forgotPassword, resetPassword,
} from "./account.js";
import { isSpeechSupported, loadVoices, getAllVoices, getVoicesFor, pickDefaultVoice } from "./voices.js";

const dropZone = document.getElementById("drop-zone");
const fileInput = document.getElementById("file-input");
const statusEl = document.getElementById("status");
const textPanel = document.getElementById("text-panel");
const voiceNote = document.getElementById("voice-note");
const engineStatus = document.getElementById("engine-status");
const naturalVoiceSetting = document.getElementById("natural-voice-setting");
const voiceModeInputs = [...document.querySelectorAll('input[name="voice-mode"]')];
const controlsBar = document.getElementById("controls");
const playBtn = document.getElementById("play-btn");
const stopBtn = document.getElementById("stop-btn");
const prevBtn = document.getElementById("prev-btn");
const nextBtn = document.getElementById("next-btn");
const controlButtons = [playBtn, stopBtn, prevBtn, nextBtn];
const readerSettings = document.getElementById("reader-settings");
const speedInput = document.getElementById("speed-input");
const speedValue = document.getElementById("speed-value");
const voiceSelect = document.getElementById("voice-select");
const allVoicesSetting = document.getElementById("all-voices-setting");
const allVoicesToggle = document.getElementById("all-voices-toggle");
const pageForm = document.getElementById("page-form");
const pageInput = document.getElementById("page-input");
const autoscrollToggle = document.getElementById("autoscroll-toggle");
const pagePosition = document.getElementById("page-position");
const timeLeftEl = document.getElementById("time-left");
const resumePrompt = document.getElementById("resume-prompt");
const resumeText = document.getElementById("resume-text");
const resumeYes = document.getElementById("resume-yes");
const resumeNo = document.getElementById("resume-no");
const ocrPanel = document.getElementById("ocr-panel");
const ocrText = document.getElementById("ocr-text");
const ocrOptions = document.getElementById("ocr-options");
const ocrLanguage = document.getElementById("ocr-language");
const ocrStart = document.getElementById("ocr-start");
const ocrRunning = document.getElementById("ocr-running");
const ocrProgress = document.getElementById("ocr-progress");
const ocrCancel = document.getElementById("ocr-cancel");
const bookTitleEl = document.getElementById("book-title");
const langChip = document.getElementById("lang-chip");
const progressFill = document.getElementById("progress-fill");
const progressTrack = document.getElementById("progress-track");

const LANGUAGE_NAMES = { ar: "Arabic", en: "English" };

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const scrollBehavior = () => (reducedMotion.matches ? "auto" : "smooth");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  statusEl.classList.toggle("error", isError);
}

const directionOf = (lang) => (lang === "ar" ? "rtl" : "ltr");

function createSentenceSpan(sentence, pageLang) {
  const span = document.createElement("span");
  span.className = "sentence";
  span.dataset.id = sentence.id;
  span.textContent = sentence.text;
  // A sentence in a different language than its page keeps its own direction.
  if (sentence.lang !== pageLang) {
    span.lang = sentence.lang;
    span.dir = directionOf(sentence.lang);
  }
  return span;
}

// Builds the text panel content in small slices so a big book never freezes the page.
// pendingPages: page numbers still waiting for text recognition.
// Returns { fragment, spans } (spans[id] = the <span> of sentence id), or null if isStale() turned true.
async function buildPanel(pages, sentences, pendingPages, isStale) {
  const sentencesByPage = Map.groupBy(sentences, (s) => s.pageNumber);
  const fragment = document.createDocumentFragment();
  const spans = [];

  const buildPage = ({ pageNumber, lang }) => {
    const pageSentences = sentencesByPage.get(pageNumber) || [];
    if (pageSentences.length === 0 && !pendingPages.has(pageNumber)) return; // nothing to read: leave it out
    const section = document.createElement("article");
    section.className = "page";
    section.id = `page-${pageNumber}`;
    section.lang = lang;
    section.dir = directionOf(lang);

    const label = document.createElement("h2");
    label.className = "page-label";
    label.textContent = `Page ${pageNumber}`;
    label.lang = "en";
    label.dir = "ltr";

    const body = document.createElement("div");
    body.className = "page-text";
    if (pendingPages.has(pageNumber)) {
      section.classList.add("scanned");
      body.textContent = "(scanned page: its text has not been recognized yet)";
      body.lang = "en";
      body.dir = "ltr";
    }
    for (const sentence of pageSentences) {
      const span = createSentenceSpan(sentence, lang);
      spans[sentence.id] = span;
      body.append(span, " ");
    }

    section.append(label, body);
    fragment.append(section);
  };

  const finished = await forEachInSlices(pages, buildPage, isStale);
  return finished ? { fragment, spans } : null;
}

// ---------- Playback ----------

const speechSupported = isSpeechSupported();
const voicesReady = speechSupported ? loadVoices() : Promise.resolve([]);

// Say up front when this browser can't speak at all (the natural English voice still can).
if (!speechSupported) {
  const supportNote = document.getElementById("support-note");
  supportNote.textContent =
    "This browser can't read text aloud with its own voices. Try a recent Chrome, Edge, Safari or Firefox." +
    (new URLSearchParams(location.search).get("voice") !== "browser" ? " The natural English voice may still work here." : "");
  supportNote.hidden = false;
}
let sentenceSpans = []; // sentenceSpans[id] is the <span> of that sentence
let currentSpan = null;
let bookSentences = [];
let book = null; // { key, pageCount, wordsFrom } for the open PDF
let chosenVoices = {}; // browser voice picked per language: { en: "Samantha" }; missing = automatic
let pickerLang = null; // the language the voice picker is showing voices for
let rawBook = null; // { file, key, pages } as extracted (OCR fills in page text later)
let ocrJob = null; // the running text recognition, if any
let wantedKey = null; // the shelf book the user asked to continue, until they open a file
let sleepDeadline = null; // sleep timer: ms timestamp, for the minutes options
let sleepAtPageEnd = null; // sleep timer: page number, for "end of this page"
let sleepTicker = null;
let lastMediaPage = null; // the page shown on the lock screen

// The sentence at the reading position (the last one while waiting at the end for OCR).
const currentSentence = () => bookSentences[Math.min(player.currentIndex, bookSentences.length - 1)];

const ERROR_MESSAGES = {
  "not-allowed": "The browser blocked speech. Press Play again.",
  "language-unavailable": "No voice is available for this language. Try Edge on Windows, or install a voice in your system settings.",
  "voice-unavailable": "The selected voice is not available. Try another voice or browser.",
};

// English is read by the natural voice (Kokoro) when it is switched on. It has no Arabic, so
// Arabic, and English when the natural voice is off or failed, use the browser's own voices.
// Add ?voice=browser to the address to remove the natural voice completely.
const useNaturalVoice = new URLSearchParams(location.search).get("voice") !== "browser";
const browserSpeech = createBrowserSpeech({ voiceFor: chosenVoiceFor });
const kokoro = useNaturalVoice ? createKokoroEngine({ onStatus: showEngineStatus }) : null;
let naturalVoiceOn = false;

function engineFor(sentence) {
  return naturalVoiceOn && kokoro?.isUsable() && sentence.lang === "en" ? kokoro : browserSpeech;
}

// The natural voice runs on the server, so it is on by default. The user's own choice always wins.
async function initNaturalVoiceSetting() {
  if (!kokoro) {
    naturalVoiceSetting.hidden = true;
    return;
  }
  const saved = loadSettings().naturalVoice;
  naturalVoiceOn = typeof saved === "boolean" ? saved : true;
  showVoiceMode();
  if (naturalVoiceOn) maybeLoadNaturalVoice();
  else engineStatus.textContent = "Using your device's built-in voices. Choose “Natural voice” for a more human sound.";
  updateAvailability();
}

function maybeLoadNaturalVoice() {
  if (naturalVoiceOn && kokoro && bookSentences.some((s) => s.lang === "en")) kokoro.load().catch(() => {}); // status goes to the page
}

function showVoiceMode() {
  for (const input of voiceModeInputs) input.checked = input.value === (naturalVoiceOn ? "natural" : "browser");
}

function setVoiceMode() {
  naturalVoiceOn = voiceModeInputs.find((input) => input.checked)?.value === "natural";
  if (naturalVoiceOn) kokoro?.reset(); // choosing it again is a fresh try
  saveSettings({ naturalVoice: naturalVoiceOn });
  if (!naturalVoiceOn) {
    engineStatus.textContent = "Using your device's built-in voices. Nothing is sent anywhere.";
  }
  maybeLoadNaturalVoice();
  player.restartIfPlaying(); // hear the change right away
  updateAvailability();
}
for (const input of voiceModeInputs) input.addEventListener("change", setVoiceMode);

function showEngineStatus({ state, message }) {
  if (state === "loading") {
    engineStatus.textContent = "Connecting to the natural voice…";
  } else if (state === "ready") {
    engineStatus.textContent = "Natural English voice ready.";
  } else if (state === "failed") {
    engineStatus.textContent = `The natural voice could not be reached (${message}). Using your browser's voice for English instead.`;
    track("voice_fallback");
    if (book) toast("Can't reach the natural voice, so your browser's voice is reading for now. It switches back when the connection returns.");
    updateAvailability();
  }
}

function highlightSentence(id, { scroll = true } = {}) {
  currentSpan?.classList.remove("current");
  currentSpan = sentenceSpans[id] || null;
  currentSpan?.classList.add("current");
  if (currentSpan && scroll && autoscrollToggle.checked) currentSpan.scrollIntoView({ block: "center", behavior: scrollBehavior() });

  const sentence = bookSentences[id];
  if (!sentence) return;
  if (sleepAtPageEnd !== null && sentence.pageNumber > sleepAtPageEnd && player.isPlaying) {
    player.pause();
    endSleepTimer("The sleep timer paused reading at the end of the page.");
  }
  if (sentence.lang !== pickerLang) renderVoicePicker();
  updatePosition();
  saveBookProgress();
  if (player.isPlaying && sentence.pageNumber !== lastMediaPage) {
    lastMediaPage = sentence.pageNumber;
    updateMediaSession();
  }
}

// ---------- Voices ----------

function chosenVoiceFor(lang) {
  const name = chosenVoices[lang];
  return (name && getAllVoices().find((v) => v.name === name)) || pickDefaultVoice(lang);
}

function addOption(label, value, selected) {
  const option = new Option(label, value, false, selected);
  voiceSelect.append(option);
}

// The picker shows voices for the language of the current sentence.
function renderVoicePicker() {
  const sentence = currentSentence();
  pickerLang = sentence ? sentence.lang : null;
  voiceSelect.replaceChildren();
  if (!pickerLang) return;

  const usesNatural = engineFor(sentence) === kokoro;
  allVoicesSetting.hidden = usesNatural;
  if (usesNatural) {
    for (const v of NATURAL_VOICES) addOption(`${v.label} · natural`, v.id, v.id === kokoro.voice);
    return;
  }

  const langName = LANGUAGE_NAMES[pickerLang] || pickerLang;
  const voices = allVoicesToggle.checked ? getAllVoices() : getVoicesFor(pickerLang);
  const chosen = chosenVoices[pickerLang];
  addOption(voices.length ? `Automatic (best ${langName} voice)` : `Automatic (no ${langName} voice found)`, "", !chosen);
  // Voices that aren't on the device send the text to the browser maker's service: say so.
  for (const v of voices) addOption(`${v.name} (${v.lang})${v.localService ? "" : " · online"}`, v.name, v.name === chosen);
}

voiceSelect.addEventListener("change", () => {
  if (allVoicesSetting.hidden) {
    kokoro.setVoice(voiceSelect.value);
  } else if (voiceSelect.value) {
    chosenVoices[pickerLang] = voiceSelect.value;
  } else {
    delete chosenVoices[pickerLang];
  }
  saveBookProgress();
  player.restartIfPlaying();
});

allVoicesToggle.addEventListener("change", renderVoicePicker);
voicesReady.then(() => renderVoicePicker());

// ---------- Speed, position and time left ----------

const WORDS_PER_MINUTE = 160; // typical speaking speed at 1x
const countWords = (text) => text.split(/\s+/).filter(Boolean).length;

// wordsFrom[i] = number of words from sentence i to the end of the book.
function buildWordsFrom(sentences) {
  const wordsFrom = new Array(sentences.length + 1).fill(0);
  for (let i = sentences.length - 1; i >= 0; i--) wordsFrom[i] = wordsFrom[i + 1] + countWords(sentences[i].text);
  return wordsFrom;
}

function formatDuration(minutes) {
  if (minutes < 1) return "less than a minute left";
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return h > 0 ? `about ${h} h ${m} min left` : `about ${m} min left`;
}

function updatePosition() {
  const sentence = currentSentence();
  if (!book || !sentence) {
    pagePosition.textContent = "";
    timeLeftEl.textContent = "";
    langChip.hidden = true;
    progressFill.style.width = "0%";
    return;
  }
  pagePosition.textContent = `Page ${sentence.pageNumber} of ${book.pageCount}`;
  timeLeftEl.textContent = formatDuration(book.wordsFrom[player.currentIndex] / (WORDS_PER_MINUTE * player.rate));
  langChip.hidden = false;
  langChip.textContent = sentence.lang === "ar" ? "AR" : "EN";
  langChip.title = `Reading ${LANGUAGE_NAMES[sentence.lang] || sentence.lang}`;
  langChip.setAttribute("aria-label", langChip.title);
  const total = book.wordsFrom[0] || 1;
  const percent = Math.round(((total - book.wordsFrom[Math.min(player.currentIndex, bookSentences.length)]) / total) * 100);
  progressFill.style.width = `${percent}%`;
  progressTrack.setAttribute("aria-valuenow", String(percent));
}

function showRate(rate) {
  speedInput.value = rate;
  speedValue.textContent = `${Number(rate).toFixed(1)}×`;
}

speedInput.addEventListener("input", () => showRate(speedInput.value)); // label follows while dragging
speedInput.addEventListener("change", () => {
  player.setRate(Number(speedInput.value)); // restarts the current sentence at the new speed
  updatePosition();
  saveBookProgress();
});

// ---------- Saved progress ----------

function saveBookProgress() {
  if (!book || book.positionPending || book.sample) return; // not before the saved place is restored; never the sample
  const voices = { ...chosenVoices };
  const naturalVoiceName = kokoro?.voice;
  const index = Math.min(player.currentIndex, bookSentences.length - 1);
  const page = bookSentences[index]?.pageNumber ?? 0;
  const progress = { index, page, title: book.title, pageCount: book.pageCount, rate: player.rate, voices, naturalVoiceName, savedAt: Date.now() };
  saveProgress(book.key, progress);
  syncProgress(toAccountProgress(book.key, progress)); // to the account, if signed in
  // A place found under the old "name|size|pages" key now lives under the content hash.
  if (book.legacyKey && book.legacyKey !== book.key && book.migrate) {
    book.migrate = false;
    removeProgress(book.legacyKey);
    if (shelfEntry(accountKey(book.legacyKey))) forgetBook(accountKey(book.legacyKey)).catch(() => {});
  }
  saveSettings({ rate: player.rate, voices, naturalVoiceName }); // defaults for the next new book
}

// Restores speed and voices, and returns the saved sentence index (0 if none).
// The newer of this browser's saved place and the account's (another device may be ahead).
// Looks under the content hash first, then under the old "name|size|pages" key.
function savedPlace() {
  const keys = [book.key, book.legacyKey].filter(Boolean);
  const candidates = keys.flatMap((key) => [
    { key, place: loadProgress(key) },
    { key, place: shelfEntry(accountKey(key)) },
  ]).filter((c) => c.place);
  if (candidates.length === 0) return null;
  const newest = candidates.reduce((a, b) => ((b.place.savedAt ?? 0) > (a.place.savedAt ?? 0) ? b : a));
  book.migrate = newest.key !== book.key;
  return newest.place;
}

function restoreSettings() {
  const saved = savedPlace();
  const defaults = loadSettings();
  const rate = saved?.rate ?? defaults.rate ?? 1;
  chosenVoices = { ...(saved?.voices ?? defaults.voices ?? {}) };
  kokoro?.setVoice(saved?.naturalVoiceName ?? defaults.naturalVoiceName);
  player.setRate(rate);
  showRate(rate);
  const index = saved?.index ?? 0;
  return index > 0 && index < bookSentences.length ? index : 0;
}

// Goes to the saved place once the whole book is ready, unless the user already started elsewhere.
function restorePosition() {
  if (!book?.positionPending) return;
  book.positionPending = false;
  if (player.isPlaying || player.currentIndex !== 0) return;
  const savedIndex = restoreSettings();
  player.goTo(savedIndex); // highlights and scrolls to it without playing
  if (savedIndex > 0) offerToContinue(savedIndex);
}

function offerToContinue(index) {
  resumeText.textContent = `Continue from page ${bookSentences[index].pageNumber}?`;
  resumePrompt.hidden = false;
}

function hideResumePrompt() {
  resumePrompt.hidden = true;
}

resumeYes.addEventListener("click", () => {
  hideResumePrompt();
  player.play(player.currentIndex);
});
resumeNo.addEventListener("click", () => {
  hideResumePrompt();
  player.goTo(0);
});

const player = createPlayer({
  engines: kokoro ? [browserSpeech, kokoro] : [browserSpeech],
  engineFor,
  onSentenceStart: highlightSentence,
  onStateChange: (playing) => {
    playBtn.classList.toggle("playing", playing);
    playBtn.setAttribute("aria-pressed", String(playing)); // a toggle: "Play", pressed while playing
    document.body.classList.toggle("is-playing", playing);
    mediaPlaying(playing);
  },
  onFinished: () => setStatus("Finished reading."),
  onError: (code) => setStatus(ERROR_MESSAGES[code] || `Speech stopped because of an error (${code}).`, true),
  moreComing: () => ocrJob !== null || Boolean(rawBook?.loading),
  onWaiting: () => setStatus(WAITING_MESSAGE),
});
const WAITING_MESSAGE = "Waiting for the next page to be recognized…";

function setControlsEnabled(enabled) {
  for (const button of controlButtons) button.disabled = !enabled;
}

// Warn if some text in the book can only be spoken by a browser voice that this device lacks.
async function updateVoiceNote() {
  await voicesReady;
  const languages = [...new Set(bookSentences.map((s) => s.lang))];
  const missing = languages.filter(
    (lang) => engineFor({ lang }) === browserSpeech && (!speechSupported || getVoicesFor(lang).length === 0)
  );
  voiceNote.hidden = missing.length === 0;
  if (missing.length === 0) return;

  const names = missing.map((lang) => LANGUAGE_NAMES[lang] || lang).join(" and ");
  voiceNote.textContent = speechSupported
    ? `No ${names} voice was found on this device, so that text may not be read aloud. Try Edge on Windows, or install a ${names} voice in your system settings.`
    : `Your browser does not support speech synthesis, so ${names} text cannot be read aloud. Try Chrome, Edge or Safari.`;
}

function updateAvailability() {
  const hasText = bookSentences.length > 0;
  const needsBrowserSpeech = bookSentences.some((s) => engineFor(s) === browserSpeech);
  setControlsEnabled(hasText && (speechSupported || !needsBrowserSpeech));
  updateVoiceNote();
  renderVoicePicker(); // the natural voice may have been switched on/off or failed
}

// Where the reading position lands in a rebuilt sentence list: same page, same sentence number on it.
function mapIndex(oldSentences, newSentences, oldIndex) {
  if (oldSentences.length === 0) return 0;
  if (oldIndex >= oldSentences.length) return mapIndex(oldSentences, newSentences, oldSentences.length - 1) + 1;
  const { pageNumber } = oldSentences[oldIndex];
  const nthOnPage = oldIndex - oldSentences.findIndex((s) => s.pageNumber === pageNumber);
  const pageStart = newSentences.findIndex((s) => s.pageNumber >= pageNumber);
  if (pageStart === -1) return newSentences.length;
  const nextPage = newSentences.findIndex((s) => s.pageNumber > newSentences[pageStart].pageNumber);
  const pageEnd = nextPage === -1 ? newSentences.length : nextPage;
  return Math.min(pageStart + nthOnPage, pageEnd - 1);
}

const needsOcr = (page) => (page.scanned || page.reversedArabic) && !page.recognized;

let showGeneration = 0; // a newer showBook() makes older unfinished ones give up

// (Re)builds the sentences from rawBook and shows them: early while a big PDF is still being read,
// again when it is complete, and after each OCR page. Returns false if a newer call replaced it.
async function showBook() {
  const generation = ++showGeneration;
  const target = rawBook;
  const isStale = () => generation !== showGeneration || rawBook !== target;

  const sourcePages = target.pages.map((page) => (needsOcr(page) && page.scanned ? { ...page, text: "" } : page));
  // Pages without text are left out; only while recognition runs do its pages keep a placeholder.
  const pending = ocrJob ? new Set(target.pages.filter((p) => needsOcr(p) && p.scanned).map((p) => p.pageNumber)) : new Set();
  const { pages, sentences } = await processPagesInBackground(sourcePages);
  if (isStale()) return false;
  const built = await buildPanel(pages, sentences, pending, isStale);
  if (!built) return false;

  // From here on everything happens at once, so the reading position stays consistent.
  const oldSentences = bookSentences;
  const index = mapIndex(oldSentences, sentences, player.currentIndex);
  textPanel.replaceChildren(built.fragment);
  sentenceSpans = built.spans;
  currentSpan = null;
  bookSentences = sentences;

  // Text was added while a book is open: keep reading without interruption.
  if (book && oldSentences.length > 0) {
    book.wordsFrom = buildWordsFrom(sentences);
    player.replaceSentences(sentences, index);
    if (statusEl.textContent === WAITING_MESSAGE) setStatus("");
    if (index < sentences.length) highlightSentence(index, { scroll: player.isPlaying });
    updateAvailability();
    return true;
  }

  player.setSentences(sentences);
  maybeLoadNaturalVoice();
  updateAvailability();
  if (sentences.length === 0) return true;

  book = {
    key: target.key,
    legacyKey: target.legacyKey,
    title: target.file.name,
    pageCount: target.pageCount,
    wordsFrom: buildWordsFrom(sentences),
    positionPending: true,
    sample: Boolean(target.sample),
  };
  pageInput.max = book.pageCount;
  readerSettings.hidden = false;
  bookTitleEl.textContent = target.file.name.replace(/\.pdf$/i, "");
  document.body.classList.add("has-book");
  controlsBar.hidden = false;
  wantedKey = null;
  restoreSettings();
  player.goTo(0);
  if (!target.loading) restorePosition();
  return true;
}

function resetPlayer() {
  book = null; // first, so clearing the player doesn't overwrite saved progress
  player.setSentences([]);
  bookSentences = [];
  setControlsEnabled(false);
  voiceNote.hidden = true;
  sentenceSpans = [];
  currentSpan = null;
  readerSettings.hidden = true;
  hideResumePrompt();
  updatePosition();
  cancelOcr();
  rawBook = null;
  currentLoad = null;
  ocrPanel.hidden = true;
  bookTitleEl.textContent = "";
}

initNaturalVoiceSetting();

playBtn.addEventListener("click", () => {
  hideResumePrompt(); // pressing Play answers "continue?" with yes
  player.toggle();
});

// Click a sentence to read from there (but not when the user is selecting text).
textPanel.addEventListener("click", (event) => {
  const span = event.target.closest(".sentence");
  if (!span || !window.getSelection().isCollapsed) return;
  hideResumePrompt();
  player.play(Number(span.dataset.id));
});

pageForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!book) return;
  const pageNumber = Math.min(Math.max(Math.round(Number(pageInput.value)) || 1, 1), book.pageCount);
  const index = bookSentences.findIndex((s) => s.pageNumber >= pageNumber);
  if (index === -1) {
    setStatus(`There is no text from page ${pageNumber} on.`, true);
    return;
  }
  hideResumePrompt();
  player.goTo(index);
  sentenceSpans[index]?.scrollIntoView({ block: "center", behavior: scrollBehavior() }); // even with auto-scroll off
  pageInput.value = "";
  pageInput.blur(); // so Space controls playback again
});

autoscrollToggle.checked = loadSettings().autoscroll ?? true;
autoscrollToggle.addEventListener("change", () => saveSettings({ autoscroll: autoscrollToggle.checked }));
stopBtn.addEventListener("click", () => player.stop());
prevBtn.addEventListener("click", () => player.previous());
nextBtn.addEventListener("click", () => player.next());

// ---------- Keyboard shortcuts ----------

const EARLY_PAGES = 15; // a book with at least twice this many pages is shown after this many
let currentLoad = null; // identifies the PDF being opened, so a slower earlier one is ignored

const SHORTCUTS = {
  " ": () => player.toggle(),
  ArrowLeft: () => player.previous(),
  ArrowRight: () => player.next(),
};
const TYPING_INPUT_TYPES = new Set(["text", "number", "search", "url", "email", "tel", "password", "range"]);

function isTypingTarget(el) {
  if (el.isContentEditable) return true;
  if (el.matches("textarea, select")) return true;
  return el.matches("input") && TYPING_INPUT_TYPES.has(el.type);
}

function shortcutFor(event) {
  const usable = player.sentenceCount > 0 && !event.ctrlKey && !event.metaKey && !event.altKey;
  if (!usable || isTypingTarget(event.target) || event.target === fileInput) return null;
  return SHORTCUTS[event.key] || null;
}

document.addEventListener("keydown", (event) => {
  const action = shortcutFor(event);
  if (!action) return;
  event.preventDefault();
  if (!event.repeat) action();
});

// A focused button would also "click" on Space key-up and toggle twice.
document.addEventListener("keyup", (event) => {
  if (event.key === " " && shortcutFor(event)) event.preventDefault();
});

// ---------- Scanned PDFs (OCR) ----------

const SCANNED_SHARE_TO_ASK = 0.3; // ask about OCR when at least this share of pages has no text
const OCR_SAVE_EVERY = 5; // pages

// Pages recognized on an earlier visit are reused, as long as the PDF is the same.
function applySavedOcr() {
  const saved = loadOcrText(rawBook.key) || (rawBook.legacyKey && loadOcrText(rawBook.legacyKey));
  if (!saved) return;
  for (const page of rawBook.pages) {
    const text = saved.pages?.[page.pageNumber];
    if (needsOcr(page) && typeof text === "string") Object.assign(page, { text, recognized: true });
  }
  ocrLanguage.value = saved.language;
}

function defaultOcrLanguage() {
  if (rawBook.pages.some((p) => p.reversedArabic)) return "ara";
  const saved = loadSettings().ocrLanguage;
  if (saved) return saved;
  return (navigator.language || "").startsWith("ar") ? "ara" : "eng";
}

// Shows the "Recognize text?" offer when it is worth it. Returns true if it was shown.
function offerOcr() {
  const pages = rawBook.pages;
  const pending = pages.filter(needsOcr);
  const scanned = pages.filter((p) => p.scanned).length;
  const reversed = pending.filter((p) => p.reversedArabic).length;
  const worthAsking = pending.length > 0 && (scanned / pages.length >= SCANNED_SHARE_TO_ASK || reversed > 0);
  ocrPanel.hidden = !worthAsking;
  if (!worthAsking) return false;

  const alreadyDone = pages.some((p) => p.recognized);
  if (!loadOcrText(rawBook.key)) ocrLanguage.value = defaultOcrLanguage();
  ocrText.textContent = alreadyDone
    ? `${pending.length} page${pending.length === 1 ? " still needs" : "s still need"} text recognition. Continue recognizing? (slower)`
    : reversed > 0 && scanned === 0
      ? "The Arabic text in this PDF looks scrambled (reversed letters). Recognize the text from the page images instead? (slower)"
      : `This PDF looks scanned (${pending.length} of ${pages.length} pages have no text). Recognize text? (slower)`;
  ocrOptions.hidden = false;
  ocrRunning.hidden = true;
  return true;
}

function showOcrProgress({ stage, pageNumber, done, total, percent }) {
  ocrText.textContent =
    stage === "loading"
      ? `Getting the text recognizer ready… ${percent}% (the first time includes a download)`
      : `Recognizing page ${pageNumber} (${done + 1} of ${total}). You can start listening as soon as pages are done.`;
  ocrProgress.value = ((done + (stage === "recognizing" ? percent / 100 : 0)) / total) * 100;
}

async function startOcr() {
  track("ocr_started");
  const target = rawBook;
  const language = ocrLanguage.value;
  saveSettings({ ocrLanguage: language });
  const saved = loadOcrText(target.key);
  const ocrStore = { language, pages: saved?.language === language ? { ...saved.pages } : {} };
  let unsaved = 0;

  ocrOptions.hidden = true;
  ocrRunning.hidden = false;
  ocrProgress.value = 0;
  ocrCancel.focus();

  const { recognizePages } = await import("./ocr.js");
  if (rawBook !== target) return; // another book was opened meanwhile
  const job = recognizePages({
    file: target.file,
    pageNumbers: target.pages.filter(needsOcr).map((p) => p.pageNumber),
    language,
    onProgress: (progress) => rawBook === target && showOcrProgress(progress),
    onPage: (pageNumber, text) => {
      if (rawBook !== target) return;
      Object.assign(target.pages.find((p) => p.pageNumber === pageNumber), { text, recognized: true });
      ocrStore.pages[pageNumber] = text;
      if (++unsaved >= OCR_SAVE_EVERY) {
        saveOcrText(target.key, ocrStore);
        unsaved = 0;
      }
      showBook().catch(console.error);
    },
  });
  ocrJob = job;

  let failure = null;
  let cancelled = false;
  try {
    ({ cancelled } = await job.promise);
  } catch (err) {
    console.error(err);
    failure = err;
  }
  saveOcrText(target.key, ocrStore);
  if (ocrJob === job) ocrJob = null;
  player.wake(); // a player waiting at the end can finish now
  if (rawBook !== target) return;

  if (statusEl.textContent === WAITING_MESSAGE) setStatus("");
  if (failure) setStatus(`Text recognition failed: ${failure.message || failure}. Check your connection and try again.`, true);
  else if (!cancelled) setStatus(`Text recognition finished. ${bookSentences.length} sentences.`);
  if (!offerOcr()) ocrPanel.hidden = true; // offers to continue if pages are left
}

function cancelOcr() {
  ocrJob?.cancel();
  ocrJob = null;
}

ocrStart.addEventListener("click", startOcr);
ocrCancel.addEventListener("click", () => {
  cancelOcr();
  player.wake();
});

// ---------- Loading a PDF ----------

// ---------- Opening a file: loading, problems ----------

const loadingCard = document.getElementById("loading");
const loadingTitle = document.getElementById("loading-title");
const loadingDetail = document.getElementById("loading-detail");
const loadingProgress = document.getElementById("loading-progress");
const noticeCard = document.getElementById("notice");
const noticeTitle = document.getElementById("notice-title");
const noticeBody = document.getElementById("notice-body");

function showLoading(title, detail = "", fraction = null) {
  loadingCard.hidden = false;
  loadingTitle.textContent = title;
  loadingDetail.textContent = detail;
  if (fraction === null) loadingProgress.removeAttribute("value"); // still opening: no amount yet
  else loadingProgress.value = Math.round(fraction * 100);
}

const hideLoading = () => (loadingCard.hidden = true);

// A problem with the file, in plain words, with a way forward.
function showNotice(title, body, { info = false } = {}) {
  noticeCard.hidden = false;
  noticeCard.classList.toggle("info", info);
  noticeTitle.textContent = title;
  noticeBody.textContent = body;
}

const hideNotice = () => (noticeCard.hidden = true);

const PROBLEMS = {
  "not-pdf": ["That file isn't a PDF", "Choose a file that ends in .pdf. Word documents and e-books need to be saved as PDF first."],
  locked: ["This PDF is locked with a password", "Open it in a PDF app, save a copy without the password, then open that copy here."],
  damaged: ["This PDF looks damaged", "It couldn't be read. Try downloading it again, or choose another file."],
  empty: ["No text in this PDF", "It has no pages with readable text. If it's a scan of paper pages, it may be too faint to recognize."],
  failed: ["Something went wrong reading this PDF", "Try opening it again. If it keeps happening, choose another file."],
};

function showProblem(code, detail) {
  track("pdf_failed");
  const [title, body] = PROBLEMS[code] || PROBLEMS.failed;
  showNotice(title, detail ? `${body} (${detail})` : body);
}

// options.sample: the bundled sample (starts playing at once and isn't added to the shelf).
async function handleFile(file, { sample = false } = {}) {
  if (!file) return;
  resetPlayer();
  textPanel.replaceChildren();
  hideNotice();
  setStatus("");

  const looksLikePdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  if (!looksLikePdf) {
    showProblem("not-pdf");
    return;
  }

  const wanted = wantedKey; // a shelf book the user meant to open, if any
  const hashing = contentHash(file).catch((err) => {
    console.error("Could not fingerprint the book:", err);
    return null; // falls back to the name|size|pages key
  });
  const load = {};
  currentLoad = load;
  const isCurrent = () => currentLoad === load;
  showLoading(`Opening “${file.name}”…`);

  // Big books are shown after their first pages, so listening can start while the rest is read.
  const onPage = (page, total) => {
    if (!isCurrent()) return;
    rawBook ||= { file, key: bookKey(file, total), pageCount: total, pages: [], loading: true, sample };
    page.reversedArabic = !page.scanned && looksReversedArabic(page.text);
    rawBook.pages.push(page);
    if (rawBook.pages.length === EARLY_PAGES && total >= EARLY_PAGES * 2) showBook().catch(console.error);
  };
  const onProgress = (n, total) => {
    if (!isCurrent()) return;
    const ready = book ? " You can start listening already." : "";
    showLoading(`Reading “${file.name}”`, `Page ${n} of ${total}.${ready}`, (n - 1) / total);
  };

  try {
    const { extractPages } = await loadPdf();
    const pages = await extractPages(file, onProgress, onPage);
    if (!isCurrent()) return;
    rawBook ||= { file, key: bookKey(file, 0), pageCount: 0, pages: [], sample }; // a PDF with no pages
    rawBook.loading = false;
    // The book's identity is its content hash; the old name|size|pages key is kept for migration.
    const hash = await hashing;
    if (!isCurrent()) return;
    rawBook.legacyKey = bookKey(file, rawBook.pageCount);
    rawBook.key = hash ? hashKey(hash) : rawBook.legacyKey;
    if (book) Object.assign(book, { key: rawBook.key, legacyKey: rawBook.legacyKey });
    applySavedOcr();
    showLoading("Preparing the text…", "", 1);
    if (!(await showBook())) return; // another PDF was opened meanwhile
    hideLoading();
    player.wake(); // a player waiting at the end of the early pages can finish now
    if (sample) {
      book && (book.positionPending = false);
      player.play(0);
    } else {
      restorePosition();
    }
    const offered = offerOcr();
    const pageCount = `${pages.length} page${pages.length === 1 ? "" : "s"}`;
    const sameBook = wanted === accountKey(rawBook.key) || wanted === accountKey(rawBook.legacyKey);
    const wantedBook = wanted && !sameBook ? getShelf().find((b) => b.key === wanted) : null;
    if (wantedBook && bookSentences.length > 0) {
      showNotice("This is a different file", `It isn't the same file as “${wantedBook.title}” on your shelf (the contents differ), so it starts from the beginning. Your place in that book is still saved.`, { info: true });
    } else if (bookSentences.length > 0) {
      setStatus(`${pageCount}, ${bookSentences.length} sentences from “${file.name}”.`);
      if (!sample) track("pdf_opened");
    } else if (!offered) {
      showProblem("empty");
    }
  } catch (err) {
    if (!isCurrent()) return;
    hideLoading();
    console.error(err);
    showProblem(["locked", "damaged", "failed"].includes(err?.code) ? err.code : "failed");
  }
}

fileInput.addEventListener("change", () => {
  handleFile(fileInput.files[0]);
  fileInput.value = ""; // allow choosing the same file again
  fileInput.blur(); // so Space controls playback instead of reopening the file dialog
});

// The whole window takes a dropped PDF; the drop zone shows "Let go to open it".
let dragDepth = 0;
const hasFiles = (event) => [...(event.dataTransfer?.types || [])].includes("Files");
document.addEventListener("dragenter", (event) => {
  if (!hasFiles(event)) return;
  dragDepth++;
  dropZone.classList.add("dragover");
});
document.addEventListener("dragover", (event) => {
  if (hasFiles(event)) event.preventDefault();
});
document.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    dropZone.classList.remove("dragover");
  }
});
document.addEventListener("drop", (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  dropZone.classList.remove("dragover");
  handleFile(event.dataTransfer.files[0]);
});

// ---------- The sample ----------
// Fetched on the first sign of interest, so a click starts playing almost at once.

const SAMPLE_URL = "samples/sample.pdf";
let samplePromise = null;
const fetchSample = () =>
  (samplePromise ||= fetch(SAMPLE_URL)
    .then((r) => {
      if (!r.ok) throw new Error(`sample: ${r.status}`);
      return r.blob();
    })
    .catch((err) => {
      samplePromise = null;
      throw err;
    }));

async function playSample() {
  track("sample_played");
  // Inside the click: unlock audio and start connecting to the voice while the PDF loads.
  for (const engine of [browserSpeech, kokoro]) engine?.unlock?.();
  if (naturalVoiceOn) kokoro?.load().catch(() => {});
  showLoading("Opening the sample…");
  try {
    const blob = await fetchSample();
    await handleFile(new File([blob], "ReadAloud sample.pdf", { type: "application/pdf" }), { sample: true });
  } catch (err) {
    console.error(err);
    hideLoading();
    showProblem("failed", "the sample couldn't be downloaded");
  }
}

for (const id of ["sample-btn", "sample-btn-compact", "notice-sample"]) {
  const button = document.getElementById(id);
  button.addEventListener("click", playSample);
  const warm = () => {
    fetchSample().catch(() => {});
    loadPdf().catch(() => {});
  };
  button.addEventListener("pointerenter", warm, { once: true });
  button.addEventListener("focus", warm, { once: true });
}

// ---------- Accounts and the shelf ----------

const accountArea = document.getElementById("account-area");
const signInBtn = document.getElementById("sign-in-btn");
const signUpBtn = document.getElementById("sign-up-btn");
const userMenu = document.getElementById("user-menu");
const userAvatar = document.getElementById("user-avatar");
const userName = document.getElementById("user-name");
const signOutBtn = document.getElementById("sign-out-btn");
const shelfSection = document.getElementById("shelf");
const shelfList = document.getElementById("shelf-list");
const signedOutNote = document.getElementById("signed-out-note");
const authDialog = document.getElementById("auth-dialog");
const authForm = document.getElementById("auth-form");
const authTitle = document.getElementById("auth-title");
const authSub = document.getElementById("auth-sub");
const authNameField = document.getElementById("auth-name-field");
const authName = document.getElementById("auth-name");
const authEmail = document.getElementById("auth-email");
const authPassword = document.getElementById("auth-password");
const authPasswordHint = document.getElementById("auth-password-hint");
const authError = document.getElementById("auth-error");
const authSubmit = document.getElementById("auth-submit");
const authSwitch = document.getElementById("auth-switch");
const authSwitchText = document.getElementById("auth-switch-text");

let authMode = "sign-in"; // or "sign-up"

// Book spines get a colour from their title, so each book keeps its own.
const SPINES = ["#b4532a", "#5f7a5b", "#3f5c7a", "#8a5a83", "#a7802f", "#6b4a3a", "#2f6b6b", "#9a3b3b"];
function spineColour(title) {
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return SPINES[h % SPINES.length];
}

const dateFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
function whenRead(ms) {
  const days = Math.floor((Date.now() - ms) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  return dateFormat.format(ms);
}

function renderShelf(books) {
  shelfList.replaceChildren();
  for (const b of books) {
    const item = document.createElement("li");
    item.className = "book";
    item.classList.toggle("wanted", b.key === wantedKey);
    const title = b.title.replace(/\.pdf$/i, "");

    const spine = document.createElement("span");
    spine.className = "spine";
    spine.style.setProperty("--spine", spineColour(title));
    spine.setAttribute("aria-hidden", "true");

    const main = document.createElement("div");
    main.className = "book-main";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "book-open";
    open.textContent = title;
    open.title = `Open “${b.title}” again to continue`;
    open.addEventListener("click", () => {
      wantedKey = b.key;
      renderShelf(books);
      setStatus(`Choose “${b.title}” from your files to continue${b.page ? ` from page ${b.page}` : ""}.`);
      fileInput.click();
    });
    const meta = document.createElement("p");
    meta.className = "book-meta";
    const where = b.page ? `Page ${b.page} of ${b.pageCount}` : "Just started";
    meta.textContent = `${where} · ${whenRead(b.savedAt)}`;
    const bar = document.createElement("div");
    bar.className = "book-bar";
    const fill = document.createElement("span");
    fill.style.width = `${b.pageCount ? Math.min(100, Math.round((b.page / b.pageCount) * 100)) : 0}%`;
    bar.append(fill);
    main.append(open, meta, bar);

    const forget = document.createElement("button");
    forget.type = "button";
    forget.className = "book-forget";
    forget.textContent = "Remove";
    forget.setAttribute("aria-label", `Remove “${title}” from your shelf`);
    forget.addEventListener("click", async () => {
      try {
        await forgetBook(b.key);
      } catch (err) {
        setStatus(err.message, true);
      }
    });

    item.append(spine, main, forget);
    shelfList.append(item);
  }
}

onAccountChange(({ user, available, shelf }) => {
  accountArea.hidden = !available;
  signInBtn.hidden = signUpBtn.hidden = Boolean(user);
  userMenu.hidden = !user;
  signedOutNote.hidden = !available || Boolean(user);
  if (user) {
    userName.textContent = user.name;
    userAvatar.textContent = (user.name || user.email).trim().charAt(0);
  }
  shelfSection.hidden = !user;
  document.getElementById("shelf-empty").hidden = shelf.length > 0;
  if (user) renderShelf(shelf);
});

// Modes: "sign-in", "sign-up", "forgot" (ask for a reset link), "reset" (new password from a link).
const AUTH_TEXT = {
  "sign-in": ["Welcome back", "Sign in to find your place in every book.", "Sign in", "New here?", "Create an account"],
  "sign-up": ["Make yourself at home", "One account, and your place in every book follows you around.", "Create account", "Already have one?", "Sign in instead"],
  forgot: ["Forgot your password?", "Tell us your email and we'll send you a link to choose a new one.", "Send me a link", "Remembered it?", "Back to sign in"],
  reset: ["Choose a new password", "Pick a new password for your account. You'll be signed in on this device, and out everywhere else.", "Save new password", "Changed your mind?", "Back to sign in"],
};
let resetToken = null;

function setAuthMode(mode) {
  authMode = mode;
  const [title, sub, submit, switchText, switchLink] = AUTH_TEXT[mode];
  authTitle.textContent = title;
  authSub.textContent = sub;
  authSubmit.textContent = submit;
  authSwitchText.textContent = switchText;
  authSwitch.textContent = switchLink;
  authNameField.hidden = mode !== "sign-up";
  document.getElementById("auth-email-field").hidden = mode === "reset";
  document.getElementById("auth-password-field").hidden = mode === "forgot";
  document.getElementById("auth-password-label").textContent = mode === "reset" ? "New password" : "Password";
  document.getElementById("forgot-row").hidden = mode !== "sign-in";
  authPassword.autocomplete = mode === "sign-in" ? "current-password" : "new-password";
  authPasswordHint.hidden = mode === "sign-in";
  authSubmit.hidden = false;
  document.getElementById("auth-done").textContent = "";
  authError.textContent = "";
  showSuggestion(null);
}

function openAuth(mode) {
  setAuthMode(mode);
  authPassword.value = "";
  authDialog.showModal();
  ({ "sign-up": authName, reset: authPassword }[mode] || authEmail).focus();
}

signInBtn.addEventListener("click", () => openAuth("sign-in"));
signUpBtn.addEventListener("click", () => openAuth("sign-up"));
document.getElementById("signed-out-sign-up").addEventListener("click", () => openAuth("sign-up"));
document.getElementById("auth-close").addEventListener("click", () => authDialog.close());
authForm.addEventListener("input", () => (authError.textContent = ""));

const TAKEN_MESSAGE = "There is already an account with that email. Try signing in.";
const authSuggest = document.getElementById("auth-suggest");

// Offers "Did you mean …?" for a likely typo; clicking it fixes the address.
function showSuggestion(address) {
  authSuggest.replaceChildren();
  authSuggest.hidden = !address;
  if (!address) return;
  const fix = document.createElement("button");
  fix.type = "button";
  fix.className = "inline-link";
  fix.textContent = address;
  fix.addEventListener("click", () => {
    authEmail.value = address;
    showSuggestion(null);
    authError.textContent = "";
    checkEmailUsable();
  });
  authSuggest.append("Did you mean ", fix, "?");
}

// While creating an account: is the email usable and still free? Returns false (and says
// why) when it isn't. The server checks again when the account is created.
async function checkEmailUsable() {
  const email = authEmail.value.trim();
  if (authMode !== "sign-up" || !email) return true;
  let result;
  try {
    result = await checkEmail(email);
  } catch {
    return true; // can't check now
  }
  if (authMode !== "sign-up" || authEmail.value.trim() !== email) return true; // changed meanwhile
  showSuggestion(result.suggestion);
  const problem = result.taken ? TAKEN_MESSAGE : result.problem;
  if (problem) authError.textContent = problem;
  return !problem;
}
authEmail.addEventListener("change", checkEmailUsable); // when leaving the field after typing
authEmail.addEventListener("input", () => showSuggestion(null));
authSwitch.addEventListener("click", () => setAuthMode(authMode === "sign-in" ? "sign-up" : "sign-in"));
document.getElementById("forgot-btn").addEventListener("click", () => {
  setAuthMode("forgot");
  authEmail.focus();
});
authDialog.addEventListener("click", (event) => {
  if (event.target === authDialog) authDialog.close(); // a click on the dimmed backdrop
});

// Each field's problem, checked before anything is sent (the server checks again).
function authProblem(email, password) {
  if (authMode !== "reset" && (!email || !email.includes("@"))) return "Please enter your email address.";
  if (authMode === "forgot") return null;
  if ((authMode === "sign-up" || authMode === "reset") && password.length < 8) return "Passwords need at least 8 characters.";
  if (!password) return "Please enter your password.";
  return null;
}

const BUSY_LABELS = { "sign-up": "Creating your account…", "sign-in": "Signing in…", forgot: "Sending…", reset: "Saving…" };

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = authEmail.value.trim();
  const password = authPassword.value;
  const problem = authProblem(email, password);
  if (problem) return void (authError.textContent = problem);
  if (!(await checkEmailUsable())) return;

  authError.textContent = "";
  authSubmit.disabled = true;
  const label = authSubmit.textContent;
  authSubmit.textContent = BUSY_LABELS[authMode];
  const mode = authMode;
  try {
    if (mode === "forgot") {
      await forgotPassword(email);
      document.getElementById("auth-done").textContent =
        `If ${email} has an account, a link to choose a new password is on its way. It works for an hour. Check your spam folder if it doesn't arrive.`;
      authSubmit.hidden = true;
      return;
    }
    const local = allLocalProgress(); // places saved in this browser join the account
    if (mode === "sign-up") {
      await createAccount(authName.value.trim(), email, password, local);
      track("account_created");
    }
    else if (mode === "sign-in") await signIn(email, password, local);
    else await resetPassword(resetToken, password);
    authDialog.close();
    authForm.reset();
    const who = currentUser();
    const done = {
      "sign-up": `Welcome, ${who.name}. Your place in each book is now saved to your account.`,
      "sign-in": `Signed in as ${who.name}.`,
      reset: `Your password is changed, and you're signed in as ${who.name}.`,
    };
    setStatus(done[mode]);
    saveBookProgress(); // the open book, if any, joins the shelf right away
  } catch (err) {
    authError.textContent = err.message;
  } finally {
    authSubmit.disabled = false;
    authSubmit.textContent = label;
  }
});

// Opened from a password-reset email: ?reset=<token>.
{
  const params = new URLSearchParams(location.search);
  resetToken = params.get("reset");
  if (resetToken) {
    history.replaceState(null, "", location.pathname); // the token shouldn't linger in the address bar
    openAuth("reset");
  }
}

signOutBtn.addEventListener("click", async () => {
  try {
    await signOut();
    location.reload(); // start clean: no shelf, no open book from the account
  } catch (err) {
    setStatus(err.message, true);
  }
});

initAccount();

// ---------- Account settings: change password, delete account ----------

const settingsDialog = document.getElementById("settings-dialog");
const passwordForm = document.getElementById("password-form");
const pwCurrent = document.getElementById("pw-current");
const pwNew = document.getElementById("pw-new");
const pwMessage = document.getElementById("pw-message");
const pwSubmit = document.getElementById("pw-submit");
const deleteForm = document.getElementById("delete-form");
const deletePassword = document.getElementById("delete-password");
const deleteMessage = document.getElementById("delete-message");
const deleteSubmit = document.getElementById("delete-submit");

function showMessage(el, text, ok = false) {
  el.textContent = text;
  el.classList.toggle("ok", ok);
}

document.getElementById("account-btn").addEventListener("click", () => {
  const who = currentUser();
  if (!who) return;
  document.getElementById("settings-email").textContent = `Signed in as ${who.email}`;
  passwordForm.reset();
  deleteForm.reset();
  showMessage(pwMessage, "");
  showMessage(deleteMessage, "");
  settingsDialog.showModal();
});
document.getElementById("settings-close").addEventListener("click", () => settingsDialog.close());
settingsDialog.addEventListener("click", (event) => {
  if (event.target === settingsDialog) settingsDialog.close();
});
passwordForm.addEventListener("input", () => showMessage(pwMessage, ""));
deleteForm.addEventListener("input", () => showMessage(deleteMessage, ""));

// Runs a dialog action with its button showing progress, and its errors shown under the form.
async function runAction(button, busyLabel, messageEl, action) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busyLabel;
  try {
    await action();
  } catch (err) {
    showMessage(messageEl, err.message);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

passwordForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!pwCurrent.value) return showMessage(pwMessage, "Please enter your current password.");
  if (pwNew.value.length < 8) return showMessage(pwMessage, "Passwords need at least 8 characters.");
  runAction(pwSubmit, "Changing…", pwMessage, async () => {
    await changePassword(pwCurrent.value, pwNew.value);
    passwordForm.reset();
    showMessage(pwMessage, "Password changed. Other devices will ask you to sign in again.", true);
  });
});

deleteForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!deletePassword.value) return showMessage(deleteMessage, "Please enter your password to confirm.");
  if (!confirm("Delete your account and your shelf for good? This can't be undone.")) return;
  runAction(deleteSubmit, "Deleting…", deleteMessage, async () => {
    await deleteAccount(deletePassword.value);
    clearAllProgress(); // "delete account" removes everything, here too
    location.reload();
  });
});

// ---------- Player height ----------
// The fixed player must never cover the page: the page keeps exactly its height free.
new ResizeObserver(([entry]) => {
  const height = entry.borderBoxSize?.[0]?.blockSize ?? controlsBar.offsetHeight;
  document.documentElement.style.setProperty("--player-h", `${Math.ceil(height)}px`);
}).observe(controlsBar);

// ---------- Text size ----------

const TEXT_SIZES = [0.85, 0.92, 1, 1.1, 1.22, 1.36, 1.5];
const textSmaller = document.getElementById("text-smaller");
const textLarger = document.getElementById("text-larger");
const textSizeValue = document.getElementById("text-size-value");
let textSizeStep = TEXT_SIZES.indexOf(loadSettings().textSize ?? 1);
if (textSizeStep < 0) textSizeStep = 2;

function applyTextSize() {
  const scale = TEXT_SIZES[textSizeStep];
  document.documentElement.style.setProperty("--read-size", `${(1.2 * scale).toFixed(3)}rem`);
  textSizeValue.textContent = `${Math.round(scale * 100)}%`;
  textSmaller.disabled = textSizeStep === 0;
  textLarger.disabled = textSizeStep === TEXT_SIZES.length - 1;
}
function changeTextSize(delta) {
  textSizeStep = Math.min(Math.max(textSizeStep + delta, 0), TEXT_SIZES.length - 1);
  saveSettings({ textSize: TEXT_SIZES[textSizeStep] });
  applyTextSize();
  if (currentSpan && autoscrollToggle.checked) currentSpan.scrollIntoView({ block: "center" });
}
textSmaller.addEventListener("click", () => changeTextSize(-1));
textLarger.addEventListener("click", () => changeTextSize(1));
applyTextSize();

// ---------- Sleep timer ----------

const sleepSelect = document.getElementById("sleep-select");
const sleepLeft = document.getElementById("sleep-left");

function endSleepTimer(message) {
  clearInterval(sleepTicker);
  sleepTicker = null;
  sleepDeadline = null;
  sleepAtPageEnd = null;
  sleepSelect.value = "0";
  sleepLeft.textContent = "";
  if (message) setStatus(message);
}

function tickSleep() {
  const left = sleepDeadline - Date.now();
  if (left <= 0) {
    if (player.isPlaying) player.pause();
    endSleepTimer("The sleep timer paused reading. Sleep well.");
    return;
  }
  const minutes = Math.floor(left / 60000);
  const seconds = Math.floor((left % 60000) / 1000);
  sleepLeft.textContent = `${minutes}:${String(seconds).padStart(2, "0")} left`;
}

sleepSelect.addEventListener("change", () => {
  const value = sleepSelect.value;
  endSleepTimer();
  sleepSelect.value = value;
  if (value === "page") {
    sleepAtPageEnd = currentSentence()?.pageNumber ?? null;
    sleepLeft.textContent = sleepAtPageEnd ? `Stops after page ${sleepAtPageEnd}` : "";
  } else if (Number(value) > 0) {
    track("sleep_timer_set");
    sleepDeadline = Date.now() + Number(value) * 60000;
    tickSleep();
    sleepTicker = setInterval(tickSleep, 1000);
  }
});

// ---------- Theme ----------

const themeToggle = document.getElementById("theme-toggle");
function showTheme() {
  const dark = document.documentElement.dataset.theme === "dark";
  themeToggle.setAttribute("aria-pressed", String(dark));
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = dark ? "#1a1714" : "#f3ede2";
}
themeToggle.addEventListener("click", () => {
  window.__setTheme?.(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  showTheme();
});
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", showTheme);
showTheme();

// ---------- Short messages above the player ----------

const toastEl = document.getElementById("toast");
let toastTimer = null;
function toast(message, ms = 7000) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), ms);
}

// The connection came back: give the natural voice another chance.
addEventListener("online", () => {
  if (!kokoro || !naturalVoiceOn || kokoro.isUsable()) return;
  kokoro.reset();
  maybeLoadNaturalVoice();
  updateAvailability();
  if (player.isPlaying) player.restartIfPlaying();
  toast("Back online: the natural voice is reading again.");
});

// ---------- Lock screen and headphone controls (Media Session) ----------
// Browsers only show media controls while an <audio> element plays, and speech here comes
// from Web Audio or speechSynthesis, so a silent looping clip keeps the controls alive.

const mediaSession = "mediaSession" in navigator ? navigator.mediaSession : null;
let keepAlive = null;

function silentClip() {
  const rate = 8000;
  const samples = rate; // one second
  const buffer = new ArrayBuffer(44 + samples * 2);
  const v = new DataView(buffer);
  const text = (offset, s) => [...s].forEach((c, i) => v.setUint8(offset + i, c.charCodeAt(0)));
  text(0, "RIFF"); v.setUint32(4, 36 + samples * 2, true); text(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  text(36, "data"); v.setUint32(40, samples * 2, true);
  return URL.createObjectURL(new Blob([buffer], { type: "audio/wav" }));
}

function updateMediaSession() {
  if (!mediaSession || !book) return;
  const sentence = currentSentence();
  mediaSession.metadata = new MediaMetadata({
    title: book.title.replace(/\.pdf$/i, ""),
    artist: sentence ? `Page ${sentence.pageNumber} of ${book.pageCount}` : "ReadAloud",
    album: "ReadAloud",
    artwork: [
      { src: "icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
  });
}

function mediaPlaying(playing) {
  if (!mediaSession) return;
  mediaSession.playbackState = playing ? "playing" : "paused";
  if (playing) {
    keepAlive ||= Object.assign(new Audio(silentClip()), { loop: true });
    keepAlive.play().catch(() => {}); // not essential: speech plays either way
    updateMediaSession();
  } else {
    keepAlive?.pause();
  }
}

if (mediaSession) {
  const actions = {
    play: () => player.resume(),
    pause: () => player.pause(),
    stop: () => player.stop(),
    previoustrack: () => player.previous(),
    nexttrack: () => player.next(),
    seekbackward: () => player.previous(),
    seekforward: () => player.next(),
  };
  for (const [action, handler] of Object.entries(actions)) {
    try {
      mediaSession.setActionHandler(action, handler);
    } catch {
      // this browser doesn't know the action
    }
  }
}

// ---------- Installable app (works offline once visited) ----------

addEventListener("appinstalled", () => track("app_installed"));

// Once the page is up and idle, get pdf.js ready so opening the first PDF isn't slower.
const whenIdle = globalThis.requestIdleCallback || ((fn) => setTimeout(fn, 1500));
addEventListener("load", () => whenIdle(() => loadPdf().catch(() => {})));

if ("serviceWorker" in navigator && isSecureContext) {
  addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch((err) => console.warn("No offline support:", err)));
}
