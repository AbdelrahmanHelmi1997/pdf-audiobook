# PDF Audiobook Reader

Open a PDF and listen to it read aloud, like an audiobook. It works in English and Arabic, including scanned PDFs.

The PDF never leaves your device: it is opened and read in your browser, with no upload. Accounts are optional. The only exception is the optional natural English voice: it runs on the site's server, so English sentences are sent there to be spoken (nothing is stored).

## What it does

- **Reads any text PDF aloud**, sentence by sentence, highlighting the sentence being read.
- **Controls:** play/pause, stop, previous/next sentence, a speed slider (0.5× to 2×), a voice picker, and "go to page".
- **Keyboard:** <kbd>Space</kbd> play/pause, <kbd>←</kbd> / <kbd>→</kbd> previous/next sentence. You can also click any sentence to read from there.
- **Remembers your place:** reopen the same PDF and it offers "Continue from page X?" with your speed and voice.
- **Try a sample:** one click plays a bundled three-page sample (English and Arabic), with no upload and no account.
- **Accounts (optional):** sign up with an email and password (the email must be well formed and its domain must have mail servers; typos like `gmial.com` get a "Did you mean…?" hint). The "Continue reading" list shows each book with its progress and when you last opened it; open the same file on any device to continue. Books are recognised by a SHA-256 fingerprint of their contents, so only the fingerprint, title, page count and your position are stored, never the PDF. You can change your password, reset a forgotten one (by email when SMTP is set up, otherwise the link is printed in the backend log), or delete the account and everything saved for it.
- **English and Arabic:** Arabic pages show right-to-left, and each language uses a matching voice. Mixed pages work too.
- **Scanned PDFs:** if the pages are images, it offers to recognize the text (OCR). You can start listening as soon as the first page is done. Recognized text is saved, so it only happens once per book.
- **Natural English voice** (Kokoro): a neural voice that runs on the site's server, so there is nothing to download and it works on phones too. If the server can't be reached, the app uses the browser's voice instead.
- **Reading view:** the current sentence is highlighted and followed, with a progress bar, text size, speed, a sleep timer, and lock-screen / headphone controls.
- **Built for phones too:** the player sits at the bottom without covering anything; light and dark themes follow your system, with a switch that's remembered.
- **Handles big books:** an 800-page PDF shows its first pages in about 0.2 s and never freezes the page.
- **Works offline and installs like an app** (PWA). If the natural voice can't be reached mid-book, the browser voice takes over and says so.
- **Private and safe by default:** a strict Content-Security-Policy, rate limits on speech and sign-in, size caps, Secure/HttpOnly/SameSite cookies, no stored sentences, and anonymous daily event counts only. See `frontend/privacy.html`.

## Run it locally

**With the natural voice** (the backend serves the frontend too, Python 3.12):

```sh
uv venv -p 3.12 .venv && uv pip install -p .venv -r backend/requirements.txt
mkdir -p backend/models && cd backend/models
curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
cd .. && SITE_DIR=../frontend ../.venv/bin/uvicorn app:app --port 8000
```

Or with Docker, see [Run with Docker Compose](#run-with-docker-compose).

**Without the natural voice**, the app is plain HTML, CSS and JavaScript modules with no build step. It must be served over HTTP, because browsers don't load JavaScript modules from `file://` addresses. Double-clicking `frontend/index.html` will **not** work. From the `frontend` folder, run one of these:

```sh
python3 -m http.server 8000
# or
npx serve .
```

Then open <http://localhost:8000> (or the address `npx serve` prints).

To turn the natural voice off completely, open `index.html?voice=browser`.

## Browser support

| Browser | Notes |
| --- | --- |
| **Edge** (Windows) | Best built-in voices, including natural-sounding online English and Arabic voices. |
| **Safari** (Mac, iPhone, iPad) | Good built-in voices. Download more in *Settings → Accessibility → Spoken Content → Voices*. |
| **Chrome** (desktop, Android) | Works well. Its Google voices need an internet connection. |
| **Firefox** | Works, but it uses the operating system's voices, which are often more basic. |

- **No Arabic voice?** Some devices have none. The app tells you when this happens. Use Edge on Windows, or install an Arabic voice in your system's speech settings.
- **Downloads the app needs** (each fetched once, then cached by the browser):
  - only for scanned PDFs: the text-recognition engine (Tesseract.js) and its language data, from jsDelivr. Everything else, including PDF.js and the fonts, is served by this site.
- **Scrambled Arabic text:** some PDFs store Arabic text in a broken way. When the app detects reversed Arabic, it offers to recognize the text from the page images instead.

## Run with Docker Compose

The easiest way to run everything on any machine with Docker. It starts two containers:

- **frontend**: nginx serves the site and forwards `/api/` requests to the backend.
- **backend**: the Kokoro natural-voice API. It isn't reachable from outside; only the frontend's port is open.


```sh
git clone https://github.com/AbdelrahmanHelmi1997/pdf-audiobook.git
cd pdf-audiobook
docker compose up -d --build
```

Then open <http://localhost:8080>. The port only listens on this machine (127.0.0.1); to reach it from other devices, put a reverse proxy in front or set `BIND=0.0.0.0`. The first build downloads the voice model (about 325 MB) and takes a few minutes. The frontend starts once the backend has loaded the model.

Optional settings, as environment variables or in a `.env` file next to `compose.yaml`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Port on the machine |
| `BIND` | `127.0.0.1` | Address the port listens on (`0.0.0.0` = all networks) |
| `LOG_TIMING` | `1` | Log one line per sentence with timings (never the text); `0` turns it off |
| `WORKERS` | auto | Sentences the backend makes at the same time (1 per 8 cores, rounded up) |
| `THREADS` | auto | CPU cores each worker uses (the available cores split between the workers) |
| `CPUS` | all | Cap on the CPU cores the backend may use, to leave room for other programs |
| `MODEL` | `kokoro-v1.0.onnx` | Use `kokoro-v1.0.int8.onnx` (smaller, slightly lower quality) on machines with under 1 GB of free memory |

Stop it with `docker compose down`. After pulling new code, run `docker compose up -d --build` again.

Phones and other devices reach it over plain HTTP, which works for this app. To put it on the internet, run it behind a reverse proxy that adds HTTPS.

## Project layout

```
frontend/
  Dockerfile        nginx image that serves the site
  nginx.conf        serves the files and forwards /api/ to the backend
  index.html
  css/style.css
  js/
    main.js         wires the page together (UI, loading, playback, saving)
    pdf.js          opens PDFs, extracts text per page, renders pages for OCR
    text.js         cleans text, removes headers/footers, splits sentences, detects language
    text-worker.js  runs text.js in a background thread for big books
    background.js   background-thread helper and "work in small slices" helper
    player.js       the sentence queue: play, pause, stop, next/previous, jump
    browser-speech.js voice engine using the browser's speechSynthesis
    kokoro.js       natural English voice engine (asks the backend for audio)
    voices.js       loads and picks browser voices
    ocr.js          text recognition for scanned pages (Tesseract.js)
    storage.js      saved settings, reading progress and recognized text (localStorage)
backend/
  Dockerfile        Kokoro voice API image (downloads the model at build time)
  app.py            Kokoro text-to-speech API (FastAPI)
  requirements.txt
compose.yaml        runs frontend + backend together
samples/            test PDFs: English, Arabic, mixed, scanned, broken, 300 and 400 pages
```

## Not included yet

- Paid natural voices (OpenAI, ElevenLabs, Azure). These need a server to keep the API key secret.
- Downloading the audio as an MP3.
- Accounts or syncing progress between devices.

## Tests

End-to-end and accessibility tests (Playwright + axe) live in `tests/e2e` and run in Chromium, Firefox and WebKit. They cover the sample, Arabic, upload/play/pause/keyboard, resuming, error states, reader settings, the full account lifecycle (sign-up, sync between two browsers, sign-out, password reset, delete), zero axe violations in both themes, and layout at 375, 768 and 1280 px.

```sh
docker compose -f compose.yaml -f tests/compose.e2e.yaml up -d --build   # test settings
cd tests/e2e && npm ci && npx playwright install chromium firefox webkit
npx playwright test
```

`tests/compose.e2e.yaml` turns off the email DNS check and raises the sign-in limit so tests can use `example.com` accounts; never use it for a real server. GitHub Actions runs the same suite on every push (`.github/workflows/e2e.yml`).
