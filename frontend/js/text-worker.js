// Runs the text pipeline (cleaning + sentence splitting) off the main thread, so big books don't freeze the page.
import { processPages } from "./text.js";

self.onmessage = ({ data: { id, pages } }) => {
  try {
    self.postMessage({ id, result: processPages(pages) });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
