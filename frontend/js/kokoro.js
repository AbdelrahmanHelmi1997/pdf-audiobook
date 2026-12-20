// Natural-sounding English voice: Kokoro (82M-parameter neural TTS) running on the server
// that hosts this site (see backend/app.py). Nothing is downloaded to the device: each English
// sentence is sent to the server, which sends back its audio.

const API_BASE = "api/"; // relative, so it also works when the site lives under a sub-path
const DEFAULT_VOICE = "af_heart"; // highest-graded Kokoro voice
const REQUEST_TIMEOUT_MS = 60_000; // a sleeping server can take a while to answer the first time

// The better-graded Kokoro voices, for the voice picker. The first letter sets the accent
// (a = American, b = British), the second the gender.
export const NATURAL_VOICES = [
  { id: "af_heart", label: "Heart (US, female)" },
  { id: "af_bella", label: "Bella (US, female)" },
  { id: "af_nicole", label: "Nicole (US, female, soft)" },
  { id: "am_michael", label: "Michael (US, male)" },
  { id: "am_fenrir", label: "Fenrir (US, male)" },
  { id: "bf_emma", label: "Emma (UK, female)" },
  { id: "bm_george", label: "George (UK, male)" },
  { id: "bm_fable", label: "Fable (UK, male)" },
];
const MIN_SPEED = 0.5;
const MAX_SPEED = 2;
const CACHE_LIMIT = 16; // generated sentences kept in memory (the current one plus look-ahead)
const MAX_PARALLEL = 2; // sentences requested at once (the server works on several in parallel)
const RETRIES = 2; // extra tries when the server is busy (503) or the connection drops

function codedError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// The server answers with a 16-bit mono WAV that has the standard 44-byte header.
function decodeWav(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const sampleRate = view.getUint32(24, true);
  const count = (arrayBuffer.byteLength - 44) >> 1;
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) samples[i] = view.getInt16(44 + i * 2, true) / 32768;
  return { samples, sampleRate };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function synthesize(text, voice, speed) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetchWithTimeout(`${API_BASE}tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, voice, speed }),
      });
    } catch (err) {
      if (attempt >= RETRIES || err?.name === "AbortError") throw err; // timeouts are not retried
      await wait(1000 * (attempt + 1));
      continue;
    }
    if (response.ok) return decodeWav(await response.arrayBuffer());
    const retryable = response.status === 503 || response.status === 502 || response.status === 504;
    if (!retryable || attempt >= RETRIES) throw new Error(`server answered ${response.status}`);
    const retryAfter = Number(response.headers.get("Retry-After")) || attempt + 1;
    await wait(retryAfter * 1000);
  }
}

// onStatus({ state, percent, message }) is called as the engine connects.
// synthesizeSpeech is only replaced in tests.
export function createKokoroEngine({ onStatus = () => {}, synthesizeSpeech = synthesize } = {}) {
  let state = "idle"; // idle | loading | ready | failed
  let loadPromise = null;
  let voice = DEFAULT_VOICE;

  let audioContext = null;
  let currentSource = null;
  let playToken = 0; // bumped by cancel() so stale speak() calls give up

  const cache = new Map(); // "voice|speed|text" -> Promise<{ samples, sampleRate }>
  let queue = []; // generation jobs not started yet
  let generating = 0; // requests in progress

  function setState(newState, details = {}) {
    state = newState;
    onStatus({ state, percent: 0, message: "", ...details });
  }

  // ---------- Connecting ----------

  async function doLoad() {
    setState("loading");
    try {
      const response = await fetchWithTimeout(`${API_BASE}health`);
      if (!response.ok) throw new Error(`server answered ${response.status}`);
      const { ok } = await response.json();
      if (!ok) throw new Error("the voice server is still starting");
    } catch (err) {
      console.error("Natural voice unavailable:", err);
      const message = err?.name === "AbortError" ? "the server did not answer" : String(err?.message || err);
      setState("failed", { message });
      cancelQueuedJobs("engine-unavailable");
      throw err;
    }
    setState("ready");
    pump();
  }

  function load() {
    loadPromise ||= doLoad();
    return loadPromise;
  }

  // ---------- Generating audio (a few sentences at a time, urgent ones first) ----------

  function cancelQueuedJobs(code = "canceled") {
    for (const job of queue) {
      cache.delete(job.key);
      job.reject(codedError(code));
    }
    queue = [];
  }

  function pump() {
    while (generating < MAX_PARALLEL && state === "ready" && queue.length > 0) runJob(queue.shift());
  }

  async function runJob(job) {
    generating++;
    try {
      job.resolve(await synthesizeSpeech(job.text, job.voice, job.speed));
    } catch (err) {
      cache.delete(job.key);
      job.reject(codedError("synthesis-failed", err?.message));
    }
    generating--;
    pump();
  }

  function trimCache() {
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value); // oldest first
  }

  function generateAudio(text, speed, { urgent }) {
    const key = `${voice}|${speed}|${text}`;
    if (cache.has(key)) return cache.get(key);
    if (state === "failed") return Promise.reject(codedError("engine-unavailable"));
    if (state === "idle") load().catch(() => {}); // failures are reported through onStatus

    const promise = new Promise((resolve, reject) => {
      const job = { key, text, speed, voice, resolve, reject };
      if (urgent) queue.unshift(job);
      else queue.push(job);
    });
    promise.catch(() => {}); // look-ahead results may never be awaited
    cache.set(key, promise);
    trimCache();
    pump();
    return promise;
  }

  const speedFor = (rate) => Math.min(Math.max(rate, MIN_SPEED), MAX_SPEED);

  // ---------- Playing audio ----------

  function playAudio({ samples, sampleRate }) {
    return new Promise((resolve) => {
      const buffer = audioContext.createBuffer(1, samples.length, sampleRate);
      buffer.copyToChannel(samples, 0);
      const source = audioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(audioContext.destination);
      source.onended = () => {
        if (currentSource === source) currentSource = null;
        resolve();
      };
      currentSource = source;
      source.start();
    });
  }

  return {
    name: "kokoro",
    load,

    get state() {
      return state;
    },

    // False once connecting has failed; the caller then uses another engine.
    isUsable() {
      return state !== "failed";
    },

    get voice() {
      return voice;
    },

    setVoice(name) {
      if (NATURAL_VOICES.some((v) => v.id === name)) voice = name;
    },

    // Browsers only allow audio after a click or key press, so the player calls this from one.
    unlock() {
      audioContext ||= new AudioContext();
      if (audioContext.state === "suspended") audioContext.resume();
    },

    // Start generating a sentence early so playback has no gaps.
    prepare(sentence, { rate = 1 } = {}) {
      if (state === "failed") return;
      generateAudio(sentence.text, speedFor(rate), { urgent: false });
    },

    async speak(sentence, { rate = 1 } = {}) {
      const token = playToken;
      let audio;
      try {
        audio = await generateAudio(sentence.text, speedFor(rate), { urgent: true });
      } catch (err) {
        if (token !== playToken || err.code === "canceled") return;
        throw err;
      }
      if (token !== playToken) return;
      this.unlock();
      await playAudio(audio);
    },

    cancel() {
      playToken++;
      cancelQueuedJobs();
      currentSource?.stop(); // fires "ended", which settles the pending speak()
    },
  };
}
