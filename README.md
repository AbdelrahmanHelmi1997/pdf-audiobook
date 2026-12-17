# PDF Audiobook Reader

Open a PDF and listen to it read aloud, like an audiobook. It works in English and Arabic, including scanned PDFs.

The PDF never leaves your device: it is opened and read in your browser, with no upload and no account. The only exception is the optional natural English voice: it runs on the site's server, so English sentences are sent there to be spoken (nothing is stored).

## What it does

- **Reads any text PDF aloud**, sentence by sentence, highlighting the sentence being read.
- **Controls:** play/pause, stop, previous/next sentence, a speed slider (0.5× to 2×), a voice picker, and "go to page".
- **Keyboard:** <kbd>Space</kbd> play/pause, <kbd>←</kbd> / <kbd>→</kbd> previous/next sentence. You can also click any sentence to read from there.
- **Remembers your place:** reopen the same PDF and it offers "Continue from page X?" with your speed and voice.
- **English and Arabic:** Arabic pages show right-to-left, and each language uses a matching voice. Mixed pages work too.
- **Scanned PDFs:** if the pages are images, it offers to recognize the text (OCR). You can start listening as soon as the first page is done. Recognized text is saved, so it only happens once per book.
- **Natural English voice** (Kokoro): a neural voice that runs on the site's server, so there is nothing to download and it works on phones too. If the server can't be reached, the app uses the browser's voice instead.
- **Built for phones too:** large buttons fixed at the bottom of the screen, and light/dark mode that follows your system setting.
- **Handles big books:** a 400-page PDF shows its first pages almost at once while the rest loads, without freezing the page.

## Run it locally

**With the natural voice** (the site plus the Kokoro server, Python 3.12):

```sh
uv venv -p 3.12 .venv && uv pip install -p .venv -r server/requirements.txt
mkdir -p server/models && cd server/models
curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx
curl -LO https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
cd ../.. && .venv/bin/uvicorn server.app:app --port 8000
```

Or with Docker: `docker build -t pdf-audiobook . && docker run -p 8000:7860 pdf-audiobook`.

**Without the natural voice**, the app is plain HTML, CSS and JavaScript modules with no build step. It must be served over HTTP, because browsers don't load JavaScript modules from `file://` addresses. Double-clicking `index.html` will **not** work. From this folder, run one of these:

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
  - PDF.js, the text-recognition engine, and its language data, from jsdelivr;
- **Scrambled Arabic text:** some PDFs store Arabic text in a broken way. When the app detects reversed Arabic, it offers to recognize the text from the page images instead.

## Deploy

**Static site (free, no card):** GitHub Pages serves the repository as plain files. Every push to `main` updates <https://abdelrahmanhelmi1997.github.io/pdf-audiobook/>. It can't run the voice server, so there the app uses the browser's voices.

**Site + natural voice on Render (free, no card):** `render.yaml` is a Render Blueprint. In the Render dashboard choose *New → Blueprint*, pick this repository, and apply. Every push to `main` redeploys it. The free plan has 512 MB of memory and 0.1 CPU, so it uses the small int8 model (`MODEL_FILE=kokoro-v1.0.int8.onnx`). Even so, the natural voice is about 9× slower than real time there, so expect long pauses between sentences. The service also sleeps after 15 minutes without visitors and takes about a minute to wake.

**Faster natural voice (needs a payment method):**
- Google Cloud Run: `deploy/deploy-cloud-run.sh <project-id>` (2 vCPU / 2 GB, normally within the free tier).
- Hugging Face Space (Docker Spaces need PRO): `deploy/push-to-hf.sh <user>/<space>`.

The `Dockerfile` runs on any Docker host. It listens on `$PORT` (default 7860). Set `KOKORO_THREADS` to the number of CPU cores the machine really has: too many threads makes speech several times slower. Build with `--build-arg MODEL_FILE=kokoro-v1.0.int8.onnx` for the smaller model.

## Project layout

```
index.html
css/style.css
js/
  main.js           wires the page together (UI, loading, playback, saving)
  pdf.js            opens PDFs, extracts text per page, renders pages for OCR
  text.js           cleans text, removes headers/footers, splits sentences, detects language
  text-worker.js    runs text.js in a background thread for big books
  background.js     background-thread helper and "work in small slices" helper
  player.js         the sentence queue: play, pause, stop, next/previous, jump
  browser-speech.js voice engine using the browser's speechSynthesis
  kokoro.js         natural English voice engine (asks the Kokoro server for audio)
  voices.js         loads and picks browser voices
  ocr.js            text recognition for scanned pages (Tesseract.js)
  storage.js        saved settings, reading progress and recognized text (localStorage)
server/app.py       Kokoro text-to-speech server (FastAPI); also serves the site
Dockerfile          builds the site + server image (Render, Cloud Run, Hugging Face)
render.yaml         Render Blueprint (free web service)
deploy/             deploy scripts for Cloud Run and Hugging Face Spaces
samples/            test PDFs: English, Arabic, mixed, scanned, broken, 300 and 400 pages
```

## Not included yet

- Paid natural voices (OpenAI, ElevenLabs, Azure). These need a server to keep the API key secret.
- Downloading the audio as an MP3.
- Accounts or syncing progress between devices.
