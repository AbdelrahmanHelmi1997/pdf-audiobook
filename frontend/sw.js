// Service worker: makes ReadAloud installable and lets it open without a connection.
// Strategy: network first (so an update is seen at once), the saved copy when offline.
// The API (speech, accounts) is never cached: it always goes to the server.

const CACHE = "readaloud-shell-v3"; // bump when the file list changes
const SHELL = [
  "./",
  "manifest.webmanifest",
  "css/style.css",
  "faq.html",
  "fonts/amiri-arabic-normal-400.woff2",
  "fonts/amiri-arabic-normal-700.woff2",
  "fonts/fraunces-latin-ext-italic-400-600.woff2",
  "fonts/fraunces-latin-ext-normal-400-700.woff2",
  "fonts/fraunces-latin-italic-400-600.woff2",
  "fonts/fraunces-latin-normal-400-700.woff2",
  "fonts/instrument-sans-latin-ext-normal-400-600.woff2",
  "fonts/instrument-sans-latin-normal-400-600.woff2",
  "fonts/literata-latin-ext-italic-400.woff2",
  "fonts/literata-latin-ext-normal-400-600.woff2",
  "fonts/literata-latin-italic-400.woff2",
  "fonts/literata-latin-normal-400-600.woff2",
  "icons/apple-touch-icon.png",
  "icons/favicon-32.png",
  "icons/favicon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/icon-maskable-512.png",
  "icons/og-image.png",
  "js/account.js",
  "js/background.js",
  "js/browser-speech.js",
  "js/hash-worker.js",
  "js/hash.js",
  "js/kokoro.js",
  "js/main.js",
  "js/ocr.js",
  "js/pdf.js",
  "js/player.js",
  "js/storage.js",
  "js/telemetry.js",
  "js/text-worker.js",
  "js/text.js",
  "js/theme-init.js",
  "js/voices.js",
  "privacy.html",
  "samples/sample.pdf",
  "terms.html",
  "vendor/pdfjs/pdf.min.mjs",
  "vendor/pdfjs/pdf.worker.min.mjs",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.includes("/api/")) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      try {
        const response = await fetch(request);
        if (response.ok && response.type === "basic") cache.put(request, response.clone());
        return response;
      } catch (err) {
        // Offline: the saved copy, and the app page for any navigation (e.g. ?reset=...).
        const cached = await cache.match(request, { ignoreSearch: request.mode === "navigate" });
        if (cached) return cached;
        if (request.mode === "navigate") return (await cache.match("./")) || Response.error();
        throw err;
      }
    })()
  );
});
