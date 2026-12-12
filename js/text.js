const MAX_SENTENCE_LENGTH = 250; // long utterances are unreliable in some browsers
const MIN_SENTENCE_LENGTH = 12; // shorter pieces (like "Dr.") get merged into a neighbour
const SHORT_LINE_RATIO = 0.75; // a line shorter than this share of the page's longest lines ends a paragraph

const DIGITS = "\\d٠-٩۰-۹"; // Latin, Arabic-Indic and Persian digits
const PAGE_NUMBER_LINE = new RegExp(
  `^[\\s\\-–—]*(?:(?:page|p\\.?|صفحة)\\s*)?[${DIGITS}]+(?:\\s*(?:of|/|من)\\s*[${DIGITS}]+)?[\\s\\-–—]*$`,
  "i"
);

// ---------- Language ----------

const ARABIC_LETTER = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const ANY_LETTER = /\p{L}/gu;

// Returns "ar" if most letters are Arabic, otherwise "en".
export function detectLanguage(text) {
  const arabic = (text.match(ARABIC_LETTER) || []).length;
  const letters = (text.match(ANY_LETTER) || []).length;
  return letters > 0 && arabic / letters > 0.5 ? "ar" : "en";
}

// Some PDFs store Arabic in visual order, so extracted words come out reversed ("الكتاب" -> "باتكلا").
// Real Arabic has many words starting with "ال" and few ending in "لا"; reversed text is the opposite.
export function looksReversedArabic(text) {
  const words = text.normalize("NFKC").match(/[\u0621-\u064A]{3,}/g) || [];
  const starts = words.filter((w) => w.startsWith("ال")).length;
  const ends = words.filter((w) => w.endsWith("لا")).length;
  return ends >= 5 && ends > starts * 2;
}

// ---------- Cleaning ----------

// Some fonts map Arabic glyphs to Persian/Urdu look-alike letters (U+06CC, U+06A9, U+06BE); use the Arabic ones.
function foldArabicLetterVariants(text) {
  return text.replace(/\u06CC/g, "\u064A").replace(/\u06A9/g, "\u0643").replace(/[\u06BE\u06C1]/g, "\u0647");
}

function lineLengthThreshold(lines) {
  const lengths = lines.filter(Boolean).map((l) => l.length).sort((a, b) => a - b);
  if (lengths.length === 0) return 0;
  const typicalLongLine = lengths[Math.floor((lengths.length - 1) * 0.9)];
  return typicalLongLine * SHORT_LINE_RATIO;
}

// Turns raw page text into paragraphs separated by "\n".
export function cleanPageText(text) {
  // NFKC turns Arabic presentation forms (ﻓﻲ -> في) and ligatures (ﬁ -> fi) into plain letters.
  const lines = text
    .normalize("NFKC")
    .split("\n")
    .map(foldArabicLetterVariants)
    .map((line) => line.replace(/[ \t\u00A0]+/g, " ").trim())
    .filter((line) => !PAGE_NUMBER_LINE.test(line));

  const shortLine = lineLengthThreshold(lines);
  const paragraphs = [];
  let current = "";

  lines.forEach((line, i) => {
    if (line === "") {
      // A blank line is a paragraph break.
      if (current) paragraphs.push(current);
      current = "";
      return;
    }

    if (!current) {
      current = line;
    } else if (/\p{L}-$/u.test(current) && /^\p{Ll}/u.test(line)) {
      current = current.slice(0, -1) + line; // "infor-" + "mation"
    } else {
      current += " " + line; // line break in the middle of a sentence
    }

    // A short line is the end of a paragraph or a heading; a full-width line continues.
    const isLastLine = i === lines.length - 1;
    if (isLastLine || line.length < shortLine) {
      paragraphs.push(current);
      current = "";
    }
  });
  if (current) paragraphs.push(current);

  return paragraphs.join("\n");
}

// Replaces digits so "Page 3" and "Page 4" count as the same repeated line.
function lineKey(line) {
  return line.replace(new RegExp(`[${DIGITS}]+`, "g"), "#").replace(/\s+/g, " ").trim().toLowerCase();
}

// Removes short lines that repeat at the top or bottom of most pages (headers/footers).
export function removeRepeatedLines(pages, { edgeLines = 2, minShare = 0.5, maxLength = 80 } = {}) {
  if (pages.length < 3) return pages;

  // Find the header/footer candidate line indexes on each page.
  const candidatesPerPage = pages.map((page) => {
    const lines = page.text.split("\n");
    const filled = lines.map((l, i) => i).filter((i) => lines[i].trim() !== "");
    const edge = new Set([...filled.slice(0, edgeLines), ...filled.slice(-edgeLines)]);
    return { lines, indexes: [...edge].filter((i) => lines[i].trim().length <= maxLength) };
  });

  // Count on how many pages each candidate appears.
  const pageCounts = new Map();
  for (const { lines, indexes } of candidatesPerPage) {
    for (const key of new Set(indexes.map((i) => lineKey(lines[i])))) {
      pageCounts.set(key, (pageCounts.get(key) || 0) + 1);
    }
  }

  const needed = pages.length * minShare;
  return pages.map((page, p) => {
    const { lines, indexes } = candidatesPerPage[p];
    const toRemove = new Set(indexes.filter((i) => pageCounts.get(lineKey(lines[i])) >= needed));
    return { ...page, text: lines.filter((_, i) => !toRemove.has(i)).join("\n") };
  });
}

// ---------- Sentences ----------

function segmentSentences(paragraph, lang) {
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    const segmenter = new Intl.Segmenter(lang, { granularity: "sentence" });
    return [...segmenter.segment(paragraph)].map((s) => s.segment.trim()).filter(Boolean);
  }
  return paragraph.split(/(?<=[.!?؟۔])\s+/).map((s) => s.trim()).filter(Boolean);
}

// A lone capitalized word ending in a period ("Dr.", "Mrs.") starts the next sentence, not ends the last.
const TITLE_ABBREVIATION = /^\p{Lu}\p{L}{0,4}\.$/u;

// Merges tiny pieces such as "Dr." or "Yes!" into their neighbour.
function mergeShortPieces(pieces) {
  const merged = [];
  let carry = ""; // abbreviation waiting to be joined to the next piece

  for (const raw of pieces) {
    if (TITLE_ABBREVIATION.test(raw)) {
      carry = carry ? carry + " " + raw : raw;
      continue;
    }
    const piece = carry ? carry + " " + raw : raw;
    carry = "";

    const previous = merged[merged.length - 1];
    const tooShort = piece.length < MIN_SENTENCE_LENGTH || (previous && previous.length < MIN_SENTENCE_LENGTH);
    if (previous && tooShort) merged[merged.length - 1] = previous + " " + piece;
    else merged.push(piece);
  }
  if (carry) merged.push(carry);
  return merged;
}

// Splits an overly long sentence at a comma (or space) so each piece is short enough to speak.
function splitLongSentence(sentence) {
  const parts = [];
  let rest = sentence;
  while (rest.length > MAX_SENTENCE_LENGTH) {
    const window = rest.slice(0, MAX_SENTENCE_LENGTH);
    let cut = Math.max(window.lastIndexOf(","), window.lastIndexOf("،"), window.lastIndexOf(";"), window.lastIndexOf("؛"));
    if (cut < MAX_SENTENCE_LENGTH / 3) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = MAX_SENTENCE_LENGTH - 1; // no space at all: hard cut
    parts.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

// Splits cleaned text (paragraphs separated by "\n") into speakable sentences.
export function splitSentences(text, lang) {
  return text
    .split("\n")
    .filter((paragraph) => paragraph.trim())
    .flatMap((paragraph) => mergeShortPieces(segmentSentences(paragraph, lang)))
    .flatMap(splitLongSentence);
}

// Builds one flat list for the whole book: [{ id, pageNumber, text, lang }].
export function buildSentences(pages) {
  const sentences = [];
  for (const page of pages) {
    for (const text of splitSentences(page.text, page.lang)) {
      sentences.push({ id: sentences.length, pageNumber: page.pageNumber, text, lang: detectLanguage(text) });
    }
  }
  return sentences;
}

// Full pipeline: raw pages from pdf.js -> cleaned pages + sentence list.
export function processPages(rawPages) {
  const pages = removeRepeatedLines(rawPages).map((page) => {
    const text = cleanPageText(page.text);
    return { pageNumber: page.pageNumber, text, lang: detectLanguage(text) };
  });
  return { pages, sentences: buildSentences(pages) };
}
