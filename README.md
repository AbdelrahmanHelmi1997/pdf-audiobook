# PDF Audiobook Reader

Open a PDF and listen to it read aloud, like an audiobook. It works in English and Arabic, including scanned PDFs.

Everything runs in your browser. The PDF never leaves your device: there is no server, no upload and no account.

## What it does

- **Reads any text PDF aloud**, sentence by sentence, highlighting the sentence being read.
- **Controls:** play/pause, stop, previous/next sentence, a speed slider (0.5× to 2×), a voice picker, and "go to page".
- **Keyboard:** <kbd>Space</kbd> play/pause, <kbd>←</kbd> / <kbd>→</kbd> previous/next sentence. You can also click any sentence to read from there.
- **Remembers your place:** reopen the same PDF and it offers "Continue from page X?" with your speed and voice.
- **English and Arabic:** Arabic pages show right-to-left, and each language uses a matching voice. Mixed pages work too.
- **Scanned PDFs:** if the pages are images, it offers to recognize the text (OCR). You can start listening as soon as the first page is done. Recognized text is saved, so it only happens once per book.
- **Optional natural English voice** (Kokoro): a neural voice that runs in the browser. It is a one-time download of about 90–330 MB, and it works best on a desktop with WebGPU.
- **Built for phones too:** large buttons fixed at the bottom of the screen, and light/dark mode that follows your system setting.
- **Handles big books:** a 400-page PDF shows its first pages almost at once while the rest loads, without freezing the page.

## Run it locally

The app is plain HTML, CSS and JavaScript modules, with no build step. It must be served over HTTP, because browsers don't load JavaScript modules from `file://` addresses. Double-clicking `index.html` will **not** work.

From this folder, run one of these:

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
  - the natural voice model, from Hugging Face, only if you turn the natural voice on.
- **Scrambled Arabic text:** some PDFs store Arabic text in a broken way. When the app detects reversed Arabic, it offers to recognize the text from the page images instead.

## Deploy

The app is just static files, so any static host works.

**GitHub Pages**

1. Push this folder to a GitHub repository.
2. In the repository, go to *Settings → Pages*, set *Source* to "Deploy from a branch", then choose the branch and the `/ (root)` folder.
3. After a minute, the app is live at `https://<user>.github.io/<repo>/`.

**Netlify**

- Drag and drop the folder onto <https://app.netlify.com/drop>, or
- connect the repository with an empty build command and `.` as the publish directory.

Both serve over HTTPS, which the natural voice (WebGPU) and some browser features require.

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
  kokoro.js         optional natural English voice engine (Kokoro, in-browser)
  voices.js         loads and picks browser voices
  ocr.js            text recognition for scanned pages (Tesseract.js)
  storage.js        saved settings, reading progress and recognized text (localStorage)
samples/            test PDFs: English, Arabic, mixed, scanned, broken, 300 and 400 pages
```

## Not included yet

- Paid natural voices (OpenAI, ElevenLabs, Azure). These need a server to keep the API key secret.
- Downloading the audio as an MP3.
- Accounts or syncing progress between devices.
