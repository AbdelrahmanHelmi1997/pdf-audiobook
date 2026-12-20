// pdf.js 6.5.438, served from this site (vendor/pdfjs), so it works offline and needs no CDN.
import * as pdfjsLib from "../vendor/pdfjs/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;

const RANGE_CHUNK = 256 * 1024; // bytes read from the file at a time

// Error with a message that is safe to show to the user.
// code: "locked" (password), "damaged" (not a valid PDF), "failed" (anything else).
export class PdfError extends Error {
  constructor(message, code = "failed") {
    super(message);
    this.code = code;
  }
}

// Hands pdf.js the file in slices, when it asks for them, instead of copying the whole file
// into memory up front: a 500-page book starts reading after only the parts it needs.
class FileRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  constructor(file) {
    super(file.size, null);
    this.file = file;
  }

  requestDataRange(begin, end) {
    this.file
      .slice(begin, end)
      .arrayBuffer()
      .then((buffer) => this.onDataRange(begin, new Uint8Array(buffer)))
      .catch((err) => console.error("Could not read part of the PDF:", err));
  }
}

// Opens the file and returns the PDF.js document.
async function openPdf(file) {
  try {
    return await pdfjsLib.getDocument({
      range: new FileRangeTransport(file),
      length: file.size,
      rangeChunkSize: RANGE_CHUNK,
      disableAutoFetch: true, // only read the parts of the file that are needed
      disableStream: true,
      isEvalSupported: false, // the Content-Security-Policy forbids eval
    }).promise;
  } catch (err) {
    if (err.name === "PasswordException") {
      throw new PdfError("This PDF is password-protected. Remove the password and try again.", "locked");
    }
    if (err.name === "InvalidPDFException") {
      throw new PdfError("This file is not a valid PDF, or it is corrupted.", "damaged");
    }
    throw new PdfError("Could not open this PDF: " + (err.message || "unknown error"), err.name === "InvalidPDFException" ? "damaged" : "failed");
  }
}

// Zero-width Arabic marks (tanween, shadda...) are stored as separate items that sit
// slightly off the baseline and scramble the word order. They don't matter for speech.
const ARABIC_MARKS_ONLY = /^[\u064B-\u065F\u0670\s]+$/;

// Groups PDF.js text items into lines. Each line is a list of { text, x, dir }.
function groupIntoLines(items) {
  const lines = [];
  let line = null;
  let lineY = null;

  for (const item of items) {
    if (!("str" in item)) continue; // skip marked-content markers

    const text = item.str.replaceAll("\u0000", "");
    const isMark = item.width < 0.1 && ARABIC_MARKS_ONLY.test(text);
    const hasContent = text.trim() !== "" && !isMark;
    const [, , , fontSize, x, y] = item.transform;

    // A clearly different y-position starts a new line, even without an explicit EOL flag.
    // The tolerance scales with font size so superscripts stay on their line.
    const tolerance = Math.max(2, Math.abs(fontSize) * 0.5);
    if (hasContent && line && Math.abs(y - lineY) > tolerance) line = null;

    if (!line) {
      line = [];
      lines.push(line);
    }
    if (!isMark) line.push({ text, x, dir: item.dir });
    if (hasContent) lineY = y;
    if (item.hasEOL) line = null;
  }
  return lines;
}

// PDF.js returns the runs of a right-to-left line in visual (left-to-right) order,
// so they have to be reversed to read the line in the right order.
function lineToText(line) {
  const rtlLength = line.filter((i) => i.dir === "rtl").reduce((sum, i) => sum + i.text.length, 0);
  const totalLength = line.reduce((sum, i) => sum + i.text.length, 0);
  const isRtl = rtlLength > totalLength - rtlLength;

  const ordered = isRtl ? [...line].sort((a, b) => b.x - a.x) : line;
  return ordered.map((i) => i.text).join("");
}

// Joins PDF.js text items into one string, one line per "\n".
function itemsToText(items) {
  return groupIntoLines(items)
    .map(lineToText)
    .filter((text) => text.trim() !== "")
    .join("\n");
}

// A page with almost no text is probably a scanned image.
const SCANNED_PAGE_MAX_CHARS = 20;
const isScannedText = (text) => text.replace(/\s/g, "").length < SCANNED_PAGE_MAX_CHARS;

// Extracts text from every page. Returns [{ pageNumber, text, scanned }].
// onProgress(pageNumber, totalPages) is called before each page is read,
// onPage(page, totalPages) as soon as each page is done (so big books can be shown early).
export async function extractPages(file, onProgress = () => {}, onPage = () => {}) {
  const pdf = await openPdf(file);
  const pages = [];

  try {
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      onProgress(pageNumber, pdf.numPages);
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = itemsToText(content.items);
      const extracted = { pageNumber, text, scanned: isScannedText(text) };
      pages.push(extracted);
      onPage(extracted, pdf.numPages);
      page.cleanup();
    }
  } catch (err) {
    throw new PdfError(`Failed while reading page ${pages.length + 1}: ${err.message || "unknown error"}`);
  } finally {
    pdf.loadingTask.destroy(); // frees the worker and document memory
  }
  return pages;
}

// Opens a PDF for drawing its pages (used by OCR). Call close() when done.
export async function openForRendering(file) {
  const pdf = await openPdf(file);
  return {
    numPages: pdf.numPages,

    // Draws one page onto a new canvas. Scale 2 gives OCR enough detail; huge pages are capped.
    async renderPage(pageNumber, scale = 2, maxSide = 3000) {
      const page = await pdf.getPage(pageNumber);
      const natural = page.getViewport({ scale: 1 });
      const fitted = Math.min(scale, maxSide / Math.max(natural.width, natural.height));
      const viewport = page.getViewport({ scale: fitted });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const context = canvas.getContext("2d");
      context.fillStyle = "#fff"; // transparent areas would otherwise read as black
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: context, viewport }).promise;
      page.cleanup();
      return canvas;
    },

    close() {
      pdf.loadingTask.destroy();
    },
  };
}
