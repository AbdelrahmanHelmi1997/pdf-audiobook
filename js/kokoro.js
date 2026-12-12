// Natural-sounding English voice: Kokoro (82M-parameter neural TTS) running fully in the browser.
// The model downloads once from Hugging Face and is cached by the browser; no text is sent anywhere.

const KOKORO_MODULE_URL = "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js";
const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const DEFAULT_VOICE = "af_heart"; // highest-graded Kokoro voice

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

// The first generations compile GPU shaders and are slow, so do a few before the user presses Play.
const WARMUP_SENTENCES = [
  "Hello there.",
  "This is a short sentence to get everything ready.",
  "It was the best of times, it was the worst of times, it was the age of wisdom.",
];

function codedError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

export async function hasWebGpu() {
  try {
    return Boolean(navigator.gpu && (await navigator.gpu.requestAdapter()));
  } catch {
    return false;
  }
}

export function isMobileDevice() {
  const iPadOs = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1; // iPads pretend to be Macs
  return Boolean(navigator.userAgentData?.mobile) || /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "") || iPadOs;
}

// True when the user asked to save data, or is on a slow or cellular connection.
export function isMeteredConnection() {
  const connection = navigator.connection;
  if (!connection) return false;
  return connection.saveData === true || connection.type === "cellular" || ["slow-2g", "2g", "3g"].includes(connection.effectiveType);
}

// The model is a 90-330 MB download and needs a fast GPU, so only turn it on by itself where that makes sense.
export async function shouldUseNaturalVoiceByDefault() {
  return !isMobileDevice() && !isMeteredConnection() && (await hasWebGpu());
}

// WebGPU is much faster (full-precision model, ~326 MB); plain WASM uses the smaller 8-bit model (~92 MB).
async function chooseBackends() {
  const wasm = { device: "wasm", dtype: "q8" };
  return (await hasWebGpu()) ? [{ device: "webgpu", dtype: "fp32" }, wasm] : [wasm];
}

// onStatus({ state, percent, message }) is called as the model loads.
// loadModule is only replaced in tests.
export function createKokoroEngine({ onStatus = () => {}, loadModule = () => import(KOKORO_MODULE_URL) } = {}) {
  let state = "idle"; // idle | loading | ready | failed
  let tts = null;
  let loadPromise = null;
  let voice = DEFAULT_VOICE;

  let audioContext = null;
  let currentSource = null;
  let playToken = 0; // bumped by cancel() so stale speak() calls give up

  const cache = new Map(); // "voice|speed|text" -> Promise<{ samples, sampleRate }>
  let queue = []; // generation jobs not started yet
  let generating = false;

  function setState(newState, details = {}) {
    state = newState;
    onStatus({ state, percent: 0, message: "", ...details });
  }

  // ---------- Loading ----------

  function createProgressReporter() {
    const files = new Map();
    let best = 0;
    return (event) => {
      if (event.status !== "progress" || !event.total) return;
      files.set(event.file, { loaded: event.loaded, total: event.total });
      const all = [...files.values()];
      const percent = (all.reduce((sum, f) => sum + f.loaded, 0) / all.reduce((sum, f) => sum + f.total, 0)) * 100;
      best = Math.max(best, percent); // never go backwards when a new file starts
      onStatus({ state: "loading", percent: Math.round(best), message: "" });
    };
  }

  async function doLoad() {
    setState("loading");
    let lastError = null;
    try {
      const { KokoroTTS } = await loadModule();
      for (const backend of await chooseBackends()) {
        try {
          tts = await KokoroTTS.from_pretrained(MODEL_ID, { ...backend, progress_callback: createProgressReporter() });
          break;
        } catch (err) {
          console.warn(`Kokoro failed on ${backend.device}:`, err);
          lastError = err;
        }
      }
      if (!tts) throw lastError || new Error("no backend available");

      setState("loading", { percent: 100, message: "warming up" });
      for (const text of WARMUP_SENTENCES) await tts.generate(text, { voice, speed: 1 });
    } catch (err) {
      console.error("Natural voice unavailable:", err);
      tts = null;
      setState("failed", { message: String(err?.message || err) });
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

  // ---------- Generating audio (one sentence at a time, urgent ones first) ----------

  function cancelQueuedJobs(code = "canceled") {
    for (const job of queue) {
      cache.delete(job.key);
      job.reject(codedError(code));
    }
    queue = [];
  }

  async function pump() {
    if (generating || state !== "ready" || queue.length === 0) return;
    generating = true;
    const job = queue.shift();
    try {
      const audio = await tts.generate(job.text, { voice: job.voice, speed: job.speed });
      job.resolve({ samples: audio.audio, sampleRate: audio.sampling_rate });
    } catch (err) {
      cache.delete(job.key);
      job.reject(codedError("synthesis-failed", err?.message));
    }
    generating = false;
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

    // False once loading has failed; the caller then uses another engine.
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
