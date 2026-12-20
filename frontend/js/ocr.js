// Text recognition (OCR) for scanned pages, with Tesseract.js running in the browser.
// The page images never leave the device; only the recognition engine and language data are downloaded.
import { openForRendering } from "./pdf.js";

const TESSERACT_VERSION = "7.0.0";
const TESSERACT_URL = `https://cdn.jsdelivr.net/npm/tesseract.js@${TESSERACT_VERSION}/dist/tesseract.esm.min.js`;
const WORKER_URL = `https://cdn.jsdelivr.net/npm/tesseract.js@${TESSERACT_VERSION}/dist/worker.min.js`;

export const OCR_LANGUAGES = {
  eng: "English",
  ara: "Arabic",
  "eng+ara": "English + Arabic",
};

class CancelledError extends Error {}

// Recognizes the given pages one at a time, in order.
//   file, pageNumbers   the PDF and the pages to recognize
//   language            "eng", "ara" or "eng+ara"
//   onProgress({ stage, pageNumber, done, total, percent })
//   onPage(pageNumber, text)   called as soon as each page is done
// Returns { promise, cancel }. The promise resolves to { cancelled } when finished.
export function recognizePages({ file, pageNumbers, language, onProgress = () => {}, onPage = () => {} }) {
  let cancelled = false;
  let cancelNow = () => {};
  const cancelSignal = new Promise((_, reject) => {
    cancelNow = () => reject(new CancelledError());
  });
  cancelSignal.catch(() => {});

  // Waits for a step, but stops waiting as soon as the user cancels.
  const unlessCancelled = (promise) => Promise.race([promise, cancelSignal]);

  async function run() {
    let worker = null;
    let pdf = null;
    let current = { pageNumber: pageNumbers[0], done: 0 };
    const total = pageNumbers.length;

    // Tesseract reports downloading/initializing, then recognition progress of the current page.
    const logger = ({ status, progress }) => {
      const stage = status === "recognizing text" ? "recognizing" : "loading";
      onProgress({ stage, ...current, total, percent: Math.round((progress || 0) * 100) });
    };

    try {
      onProgress({ stage: "loading", ...current, total, percent: 0 });
      const Tesseract = await unlessCancelled(import(TESSERACT_URL));
      const createWorker = Tesseract.createWorker || Tesseract.default.createWorker;
      worker = await unlessCancelled(createWorker(language, 1, { workerPath: WORKER_URL, logger }));
      pdf = await unlessCancelled(openForRendering(file));

      for (const [i, pageNumber] of pageNumbers.entries()) {
        current = { pageNumber, done: i };
        onProgress({ stage: "recognizing", ...current, total, percent: 0 });
        const canvas = await unlessCancelled(pdf.renderPage(pageNumber));
        const { data } = await unlessCancelled(worker.recognize(canvas));
        canvas.width = canvas.height = 0; // free the image memory now
        onPage(pageNumber, data.text || "");
      }
      return { cancelled: false };
    } catch (err) {
      if (err instanceof CancelledError) return { cancelled: true };
      throw err;
    } finally {
      worker?.terminate();
      pdf?.close();
    }
  }

  return {
    promise: run(),
    cancel() {
      if (cancelled) return;
      cancelled = true;
      cancelNow();
    },
  };
}
