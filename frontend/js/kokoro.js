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
const CACHE_LIMIT = 40; // generated sentences kept in this tab's memory (recent ones, so "previous" is instant, plus look-ahead)
const MAX_PARALLEL = 2; // read-ahead sentences requested at once (the one playing next never waits)
const RETRIES = 3; // extra tries for a sentence someone is waiting for, when the server is busy
// Lets the server share its workers fairly between listeners (one id per browser tab).
const CLIENT_ID = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

function codedError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

// options.signal (optional) cancels the request early, e.g. when the listener skips ahead.
async function fetchWithTimeout(url, { signal, ...options } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const stop = () => controller.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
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

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(codedError("canceled"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(codedError("canceled"));
    });
  });
}

// priority: "now" (someone is waiting to hear it; retried when the server is busy) or
// "ahead" (read-ahead; given up at once when the server is busy, it is asked for again
// as "now" when its turn comes).
async function synthesize(text, voice, speed, { priority = "now", signal } = {}) {
  const retries = priority === "now" ? RETRIES : 0;
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetchWithTimeout(`${API_BASE}tts`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client-Id": CLIENT_ID },
        body: JSON.stringify({ text, voice, speed, priority }),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw codedError("canceled");
      // Offline, server down, or a timeout: the network is the problem.
      if (attempt >= retries || err?.name === "AbortError") throw codedError("network", err?.name === "AbortError" ? "the server did not answer" : "no connection");
      await wait(1000 * (attempt + 1), signal);
      continue;
    }
    if (response.ok) return decodeWav(await response.arrayBuffer());
    const retryable = response.status === 503 || response.status === 502 || response.status === 504;
    if (!retryable || attempt >= retries) throw codedError(retryable ? "network" : "rejected", `server answered ${response.status}`);
    const retryAfter = Number(response.headers.get("Retry-After")) || attempt + 1;
    await wait(retryAfter * 1000, signal);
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
  const running = new Map(); // key -> job being fetched now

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

  // ---------- Generating audio ----------
  // The sentence about to play is fetched at once, marked "now"; read-ahead sentences are
  // fetched a couple at a time, marked "ahead", so a busy server serves people first.

  function cancelQueuedJobs(code = "canceled") {
    for (const job of queue) {
      cache.delete(job.key);
      job.reject(codedError(code));
    }
    queue = [];
  }

  // Stops the requests in progress too: after a skip or pause their sentences are not
  // needed soon, and the server drops them if it has not started on them yet.
  // keepKey: the one sentence still wanted (about to be played); its request goes on.
  function cancelAllJobs(keepKey = null) {
    const kept = queue.filter((job) => job.key === keepKey);
    queue = queue.filter((job) => job.key !== keepKey);
    cancelQueuedJobs();
    queue = kept;
    for (const job of running.values()) {
      if (job.key === keepKey) continue;
      cache.delete(job.key);
      job.controller.abort();
      job.reject(codedError("canceled"));
    }
    for (const key of [...running.keys()]) if (key !== keepKey) running.delete(key);
  }

  function pump() {
    if (state !== "ready") return;
    while (queue.length > 0 && (queue[0].urgent || running.size < MAX_PARALLEL)) runJob(queue.shift());
  }

  const request = (job, priority) =>
    synthesizeSpeech(job.text, job.voice, job.speed, { priority, signal: job.controller.signal });

  async function runJob(job) {
    running.set(job.key, job);
    try {
      let audio;
      try {
        audio = await request(job, job.urgent ? "now" : "ahead");
      } catch (err) {
        // A read-ahead the server turned away, but someone is waiting for it now.
        if (!job.urgent || job.controller.signal.aborted) throw err;
        audio = await (job.promotion || request(job, "now"));
      }
      job.resolve(audio);
    } catch (err) {
      if (running.get(job.key) === job) cache.delete(job.key);
      if (err.code === "network" && job.urgent) {
        // Someone is waiting and the server can't be reached: give up on the natural voice for
        // now, so the player carries on with the browser's voice instead of going silent.
        running.delete(job.key);
        job.reject(codedError("engine-unavailable"));
        setState("failed", { message: err.message, network: true });
        cancelAllJobs();
        return;
      }
      job.reject(err.code === "canceled" ? err : codedError("synthesis-failed", err?.message));
    }
    if (running.get(job.key) === job) running.delete(job.key);
    pump();
  }

  // The listener reached a sentence still being fetched as read-ahead: ask for it as "now".
  function promote(key) {
    const queued = queue.find((job) => job.key === key);
    if (queued && !queued.urgent) {
      queued.urgent = true;
      queue = [queued, ...queue.filter((job) => job !== queued)];
      pump();
      return;
    }
    const job = running.get(key);
    if (job && !job.urgent) {
      job.urgent = true;
      job.promotion = request(job, "now"); // the server moves the queued copy to the front
      job.promotion.then(job.resolve, () => {});
    }
  }

  function trimCache() {
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value); // oldest first
  }

  const keyFor = (text, speed) => `${voice}|${speed}|${text}`;

  function generateAudio(text, speed, { urgent }) {
    const key = keyFor(text, speed);
    if (cache.has(key)) {
      if (urgent) promote(key);
      return cache.get(key);
    }
    if (state === "failed") return Promise.reject(codedError("engine-unavailable"));
    if (state === "idle") load().catch(() => {}); // failures are reported through onStatus

    const promise = new Promise((resolve, reject) => {
      const job = { key, text, speed, voice, urgent, resolve, reject, controller: new AbortController() };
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

    // Forget a failure and try the server again (the connection came back, or the user asked).
    reset() {
      if (state !== "failed") return;
      loadPromise = null;
      state = "idle";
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

    // keep (optional): the sentence about to be played; its audio, ready or on its way, is kept.
    cancel({ keep = null, rate = 1 } = {}) {
      playToken++;
      cancelAllJobs(keep ? keyFor(keep.text, speedFor(rate)) : null);
      currentSource?.stop(); // fires "ended", which settles the pending speak()
    },
  };
}
