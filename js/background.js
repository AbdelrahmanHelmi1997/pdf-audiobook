// Helpers that keep the page responsive while big books are prepared.
import { processPages } from "./text.js";

let worker = null;
let nextId = 0;
const waiting = new Map(); // request id -> { resolve, reject }

function getWorker() {
  if (worker === null) {
    try {
      worker = new Worker(new URL("./text-worker.js", import.meta.url), { type: "module" });
      worker.onmessage = ({ data: { id, result, error } }) => {
        const request = waiting.get(id);
        waiting.delete(id);
        if (error) request?.reject(new Error(error));
        else request?.resolve(result);
      };
    } catch {
      worker = false; // no module workers: do the work on the page instead
    }
  }
  return worker;
}

// Same result as processPages(pages), computed in a background thread when possible.
export function processPagesInBackground(pages) {
  const w = getWorker();
  if (!w) return Promise.resolve(processPages(pages));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    w.postMessage({ id, pages: pages.map(({ pageNumber, text }) => ({ pageNumber, text })) });
  });
}

// Lets the browser handle input and paint before continuing.
export function yieldToBrowser() {
  if (globalThis.scheduler?.yield) return globalThis.scheduler.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// Runs work(item) for each item, yielding whenever a slice of time is used up.
// Returns false if isStale() became true (the result is no longer wanted).
export async function forEachInSlices(items, work, isStale = () => false, sliceMs = 12) {
  let sliceStart = performance.now();
  for (const item of items) {
    work(item);
    if (performance.now() - sliceStart > sliceMs) {
      await yieldToBrowser();
      if (isStale()) return false;
      sliceStart = performance.now();
    }
  }
  return !isStale();
}
