const MAX_SENTENCE_LENGTH = 250; // long utterances are unreliable in some browsers
const MIN_SENTENCE_LENGTH = 12; // shorter pieces (like "Dr.") get merged into a neighbour
const SHORT_LINE_RATIO = 0.75; // a line shorter than this share of the page's longest lines ends a paragraph

const DIGITS = "\\d٠-٩۰-۹"; // Latin, Arabic-Indic and Persian digits
const HAS_LETTER_OR_DIGIT = new RegExp(`[\\p{L}${DIGITS}]`, "u");
// "12", "- 12 -", "Page 12", "12 of 300", and a bare "Page" whose number OCR missed.
const PAGE_NUMBER_LINE = new RegExp(
  `^[\\s\\-–—|]*(?:(?:(?:page|p\\.?|صفحة)\\s*)?[${DIGITS}]+(?:\\s*(?:of|/|من)\\s*[${DIGITS}]+)?|page|صفحة)[\\s\\-–—|]*$`,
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

// A chapter's big first letter is often a separate line at the bottom (or top) of the page:
// "r. and Mrs. Dursley, of number four…" … "M". Put it back in front of the first line.
function joinDropCap(lines) {
  const filled = lines.map((l, i) => i).filter((i) => lines[i] !== "");
  if (filled.length < 2) return;
  for (const edge of [filled[filled.length - 1], filled[0]]) {
    if (!/^\p{Lu}$/u.test(lines[edge])) continue;
    const first = filled.find((i) => i !== edge);
    if (!/^(?:\p{Ll}|\p{Lu}{2,}(?!\p{L}))/u.test(lines[first])) return; // "r. and Mrs." or "OOM. They"
    lines[first] = lines[edge] + lines[first];
    lines.splice(edge, 1);
    return;
  }
}

// Turns raw page text into paragraphs separated by "\n".
export function cleanPageText(text) {
  // NFKC turns Arabic presentation forms (ﻓﻲ -> في) and ligatures (ﬁ -> fi) into plain letters.
  const lines = text
    .normalize("NFKC")
    .split("\n")
    .map(foldArabicLetterVariants)
    .map((line) => line.replace(/[ \t\u00A0]+/g, " ").trim())
    .filter((line) => !PAGE_NUMBER_LINE.test(line))
    .filter((line) => line === "" || HAS_LETTER_OR_DIGIT.test(line)); // OCR specks such as "|" or "."

  joinDropCap(lines);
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

// Letters only, lowercased and without spaces: "Page 3" and "Page 4" match, and so do
// "12 CHAPTER ONE", "CHAPTER ONE |" and the spaced-out "C H A P T E R O N E" of a chapter's first page.
function lineKey(line) {
  return (line.normalize("NFKC").toLowerCase().match(/\p{L}+/gu) || []).join("");
}

// Running headers ("CHAPTER ONE", "THE BOY WHO LIVED") don't end like a sentence does.
const ENDS_LIKE_SENTENCE = /[.!?؟…,;:]["'”’»)\]]*$/;

// Removes short lines at the top or bottom of pages that are headers or footers:
// - any short line found there on at least half of the pages that have text, or
// - a heading-like line (no sentence punctuation at the end) found there on at least
//   `minRepeats` pages. Novels alternate the book and chapter titles, and the chapter one
//   changes every chapter, so neither is on half the pages.
// Pages without text yet (scanned pages still waiting for OCR) are not counted.
export function removeRepeatedLines(pages, { edgeLines = 2, minShare = 0.5, maxLength = 80, minRepeats = 3, maxHeaderLength = 60 } = {}) {
  const withText = pages.filter((page) => HAS_LETTER_OR_DIGIT.test(page.text)).length;
  if (withText < 3) return pages;

  // Find the header/footer candidate line indexes on each page. OCR specks like "|" and page
  // numbers don't take a place: on "CHAPTER ONE / 1 / THE BOY WHO LIVED" all three are at the top.
  const candidatesPerPage = pages.map((page) => {
    const lines = page.text.split("\n");
    const filled = lines
      .map((l, i) => i)
      .filter((i) => HAS_LETTER_OR_DIGIT.test(lines[i]) && !PAGE_NUMBER_LINE.test(lines[i].trim()));
    const edge = new Set([...filled.slice(0, edgeLines), ...filled.slice(-edgeLines)]);
    return { lines, indexes: [...edge].filter((i) => lines[i].trim().length <= maxLength) };
  });

  // Count on how many pages each candidate appears.
  const pageCounts = new Map();
  for (const { lines, indexes } of candidatesPerPage) {
    for (const key of new Set(indexes.map((i) => lineKey(lines[i])).filter((key) => key.length > 1))) {
      pageCounts.set(key, (pageCounts.get(key) || 0) + 1);
    }
  }

  const needed = Math.max(2, withText * minShare);
  const isRepeatedEdgeLine = (line) => {
    const key = lineKey(line);
    if (key.length < 2) return false; // a drop cap ("M"), put back by joinDropCap
    const count = pageCounts.get(key) || 0;
    if (count >= needed) return true;
    const trimmed = line.trim();
    return count >= minRepeats && trimmed.length <= maxHeaderLength && !ENDS_LIKE_SENTENCE.test(trimmed);
  };
  return pages.map((page, p) => {
    const { lines, indexes } = candidatesPerPage[p];
    const toRemove = new Set(indexes.filter((i) => isRepeatedEdgeLine(lines[i])));
    // A chapter title can take two lines ("THE LETTERS" / "FROM NO ONE"); only the first one
    // repeats as a header. Short all-caps lines straight after a removed top line go too.
    const filled = lines.map((l, i) => i).filter((i) => HAS_LETTER_OR_DIGIT.test(lines[i]) && !PAGE_NUMBER_LINE.test(lines[i].trim()));
    let top = 0;
    while (top < filled.length && toRemove.has(filled[top])) top++;
    if (top > 0) {
      for (; top < filled.length; top++) {
        const line = lines[filled[top]].trim();
        if (/\p{Ll}/u.test(line) || line.length > maxHeaderLength || ENDS_LIKE_SENTENCE.test(line) || lineKey(line).length < 2) break;
        toRemove.add(filled[top]);
      }
    }
    return { ...page, text: lines.filter((_, i) => !toRemove.has(i)).join("\n") };
  });
}

// ---------- Sentences ----------

// Titles and initials whose full stop doesn't end the sentence: "Mrs. Dursley", "Prof. McGonagall",
// "J. K. Rowling". ("No." and "U.S." are left out: they often do end a sentence.)
const ENDS_WITH_ABBREVIATION =
  /(?:^|[\s(“"'‘])(?:Mr|Mrs|Ms|Mx|Messrs|Mme|Mlle|Dr|Prof|Rev|Fr|St|Mt|Ft|Capt|Cmdr|Col|Gen|Lt|Sgt|Maj|Adm|Gov|Sen|Rep|Hon|Pres|Supt|Insp|Det|vs|e\.g|i\.e|cf|approx|Vol|Ch|Fig|pp|\p{Lu})\.$/u;

function segmentSentences(paragraph, lang) {
  let pieces;
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    const segmenter = new Intl.Segmenter(lang, { granularity: "sentence" });
    pieces = [...segmenter.segment(paragraph)].map((s) => s.segment.trim()).filter(Boolean);
  } else {
    pieces = paragraph.split(/(?<=[.!?؟۔])\s+/).map((s) => s.trim()).filter(Boolean);
  }
  // Put back together what was split after a title or an initial.
  const joined = [];
  for (const piece of pieces) {
    const previous = joined[joined.length - 1];
    if (previous && ENDS_WITH_ABBREVIATION.test(previous)) joined[joined.length - 1] = previous + " " + piece;
    else joined.push(piece);
  }
  return joined;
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

// ---------- Sentences split by a page break ----------

const SENTENCE_END = /[.!?؟…:]["'”’»)\]]*$/;
const MIN_BODY_PARAGRAPH = 40; // shorter last paragraphs may be a heading; leave them alone

// A sentence that runs over a page break ("…standing on the corner" | "of Privet Drive, but…",
// or "swoop-" | "ing past…") is joined back together on the earlier page, so it is spoken in
// one go instead of as two broken halves. Only neighbouring pages that both have text.
export function joinSentencesAcrossPages(pages) {
  const result = pages.map((page) => ({ ...page }));
  for (let i = 1; i < result.length; i++) {
    const previous = result[i - 1];
    const next = result[i];
    if (next.pageNumber !== previous.pageNumber + 1 || !previous.text || !next.text) continue;

    const before = previous.text.split("\n");
    const after = next.text.split("\n");
    const last = before[before.length - 1];
    const first = after[0];
    if (last.length < MIN_BODY_PARAGRAPH || SENTENCE_END.test(last)) continue;
    // OCR sometimes misses a full stop, so a capital letter after a page break (often a new
    // chapter) is only joined when the earlier page clearly stopped mid-sentence.
    if (!/^\p{Ll}/u.test(first) && !/[,;—–]$/.test(last)) continue;

    const hyphenated = /\p{L}-$/u.test(last) && /^\p{Ll}/u.test(first);
    const [fragment] = segmentSentences(first, next.lang || "en");
    if (!fragment) continue;
    before[before.length - 1] = hyphenated ? last.slice(0, -1) + fragment : last + " " + fragment;
    const rest = first.slice(first.indexOf(fragment) + fragment.length).trim();
    if (rest) after[0] = rest;
    else after.shift();
    previous.text = before.join("\n");
    next.text = after.join("\n");
  }
  return result;
}

// Full pipeline: raw pages from pdf.js or OCR -> cleaned pages + sentence list.
export function processPages(rawPages) {
  // Some PDFs wrap page numbers in invisible control characters (U+0091), which hides them from PAGE_NUMBER_LINE.
  const plain = rawPages.map((page) => ({ ...page, text: page.text.replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, "") }));
  const cleaned = removeRepeatedLines(plain).map((page) => {
    const text = cleanPageText(page.text);
    return { pageNumber: page.pageNumber, text, lang: detectLanguage(text) };
  });
  const pages = joinSentencesAcrossPages(cleaned).map((page) => ({ ...page, lang: detectLanguage(page.text) }));
  return { pages, sentences: buildSentences(pages) };
}
