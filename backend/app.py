"""Kokoro text-to-speech backend for the PDF audiobook reader.

One endpoint, POST /api/tts, turns an English sentence into speech (GET /api/health says
when the model is loaded). The frontend container proxies /api/ here. To run it without
Docker, from this folder (SITE_DIR also serves the frontend, so one process is enough):

    SITE_DIR=../frontend uvicorn app:app --port 8000

How it stays fast with several listeners:
- One shared ONNX session, run by KOKORO_WORKERS synthesis threads in parallel, each using
  KOKORO_THREADS CPU cores. Both default to values worked out from the CPUs the container
  may really use.
- Finished sentences are kept in memory (KOKORO_CACHE_MB), and two listeners asking for the
  same sentence at once share one synthesis.
- Requests whose listener has gone (skipped ahead, closed the tab) are dropped before any
  work is done, and when too many are waiting the server says "busy" (503) at once instead
  of letting everyone time out.
"""

import asyncio
import io
import math
import os
import threading
import wave
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from kokoro_onnx import Kokoro
from phonemizer.backend import EspeakBackend
from pydantic import BaseModel, Field

HERE = Path(__file__).resolve().parent
MODEL_DIR = Path(os.environ.get("KOKORO_MODEL_DIR", HERE / "models"))
MODEL_FILE = os.environ.get("KOKORO_MODEL_FILE", "kokoro-v1.0.onnx")
VOICES_FILE = os.environ.get("KOKORO_VOICES_FILE", "voices-v1.0.bin")
SITE_DIR = os.environ.get("SITE_DIR")  # optional: also serve the frontend (local runs only)

MAX_TEXT_LENGTH = 1500  # characters; the reader sends one sentence at a time
MIN_SPEED, MAX_SPEED = 0.5, 2.0


def available_cpus() -> int:
    """CPU cores this process may really use (CPU affinity and the container's CPU quota)."""
    try:
        cpus = len(os.sched_getaffinity(0))
    except AttributeError:  # macOS
        cpus = os.cpu_count() or 1
    try:  # cgroup v2: "max 100000" or "<quota> <period>"
        quota, period = Path("/sys/fs/cgroup/cpu.max").read_text().split()
        if quota != "max":
            cpus = min(cpus, max(1, math.ceil(int(quota) / int(period))))
    except (OSError, ValueError):
        pass
    return max(1, cpus)


def int_env(name: str, default: int) -> int:
    """A positive whole number from the environment; 0, empty or invalid means the default."""
    raw = os.environ.get(name, "").strip()
    try:
        value = int(raw or 0)
    except ValueError:
        print(f"warning: ignoring {name}={raw!r} (not a whole number), using {default}", flush=True)
        return default
    return value if value > 0 else default


CPUS = available_cpus()
# Measured on this model: one sentence at a time gets faster up to ~8 threads and slower
# after that, while two sentences at once with half the cores each give the most sentences
# per second. So: 2 workers on 4+ cores, 1 on fewer, and the cores split between them.
WORKERS = int_env("KOKORO_WORKERS", 2 if CPUS >= 4 else 1)
THREADS = int_env("KOKORO_THREADS", max(1, CPUS // WORKERS))
MAX_WAITING = int_env("KOKORO_MAX_QUEUE", 64)  # requests waiting for a worker before 503s
CACHE_BYTES = int_env("KOKORO_CACHE_MB", 256) * 1024 * 1024

kokoro: Kokoro | None = None
voices: set[str] = set()
executor: ThreadPoolExecutor | None = None
worker_slots: asyncio.Semaphore | None = None
waiting = 0  # requests queued for a worker slot

# espeak (text -> phonemes) is not thread-safe, but it takes well under a millisecond per
# sentence, so one lock around it costs nothing. Its backends are made once and reused.
phonemizer_lock = threading.Lock()
phonemizers: dict[str, EspeakBackend] = {}


def phonemize(text: str, lang: str) -> str:
    with phonemizer_lock:
        backend = phonemizers.get(lang)
        if backend is None:
            backend = phonemizers[lang] = EspeakBackend(lang, preserve_punctuation=True, with_stress=True)
        phonemes = backend.phonemize([text])[0]
    return "".join(p for p in phonemes if p in kokoro.tokenizer.vocab).strip()


def to_wav(samples: np.ndarray, sample_rate: int) -> bytes:
    """16-bit mono WAV with the standard 44-byte header (the browser reads it directly)."""
    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        wav.writeframes(pcm.tobytes())
    return buffer.getvalue()


def synthesize(text: str, voice: str, speed: float) -> bytes:
    """Runs on a worker thread. British voices (b...) get British pronunciation."""
    lang = "en-gb" if voice.startswith("b") else "en-us"
    phonemes = phonemize(text, lang)
    if not phonemes:
        raise ValueError("nothing to say")
    samples, sample_rate = kokoro.create(phonemes, voice=voice, speed=speed, is_phonemes=True)
    return to_wav(samples, sample_rate)


class AudioCache:
    """Least-recently-used WAV bytes, capped by total size."""

    def __init__(self, max_bytes: int):
        self.max_bytes = max_bytes
        self.size = 0
        self.items: OrderedDict[tuple, bytes] = OrderedDict()

    def get(self, key: tuple) -> bytes | None:
        audio = self.items.get(key)
        if audio is not None:
            self.items.move_to_end(key)
        return audio

    def put(self, key: tuple, audio: bytes) -> None:
        if len(audio) > self.max_bytes or key in self.items:
            return
        self.items[key] = audio
        self.size += len(audio)
        while self.size > self.max_bytes:
            _, old = self.items.popitem(last=False)
            self.size -= len(old)


cache = AudioCache(CACHE_BYTES)
in_flight: dict[tuple, asyncio.Future] = {}  # key -> synthesis already running for it


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global kokoro, voices, executor, worker_slots
    options = ort.SessionOptions()
    options.intra_op_num_threads = THREADS
    options.inter_op_num_threads = 1
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    # One session is shared by all workers (onnxruntime allows concurrent run() calls).
    session = ort.InferenceSession(str(MODEL_DIR / MODEL_FILE), options, providers=["CPUExecutionProvider"])
    kokoro = Kokoro.from_session(session, str(MODEL_DIR / VOICES_FILE))
    voices = set(kokoro.get_voices())
    executor = ThreadPoolExecutor(max_workers=WORKERS, thread_name_prefix="tts")
    worker_slots = asyncio.Semaphore(WORKERS)
    print(f"kokoro: {CPUS} CPUs, {WORKERS} workers x {THREADS} threads, cache {CACHE_BYTES >> 20} MB", flush=True)
    synthesize("Hello there.", "af_heart", 1.0)  # warm up (both accents)
    synthesize("Hello there.", "bf_emma", 1.0)
    yield
    executor.shutdown(wait=False, cancel_futures=True)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


class SpeechRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT_LENGTH)
    voice: str = "af_heart"
    speed: float = Field(default=1.0, ge=MIN_SPEED, le=MAX_SPEED)


def wav_response(audio: bytes) -> Response:
    return Response(audio, media_type="audio/wav", headers={"Cache-Control": "no-store"})


@app.get("/api/health")
async def health():
    return {"ok": kokoro is not None, "workers": WORKERS, "threads": THREADS, "waiting": waiting}


async def run_synthesis(key: tuple, http_request: Request) -> bytes | None:
    """Waits for a free worker, then synthesizes. None if the listener left while waiting."""
    global waiting
    if waiting >= MAX_WAITING:
        raise HTTPException(503, "busy", headers={"Retry-After": "2"})
    waiting += 1
    try:
        await worker_slots.acquire()
    finally:
        waiting -= 1
    try:
        if await http_request.is_disconnected():
            return None  # skipped or closed: don't spend CPU on it
        text, voice, speed = key
        return await asyncio.get_running_loop().run_in_executor(executor, synthesize, text, voice, speed)
    finally:
        worker_slots.release()


@app.post("/api/tts")
async def tts(request: SpeechRequest, http_request: Request):
    if request.voice not in voices:
        raise HTTPException(400, f"unknown voice: {request.voice}")
    text = " ".join(request.text.split())
    if not text:
        raise HTTPException(400, "empty text")
    key = (text, request.voice, round(request.speed, 2))

    audio = cache.get(key)
    if audio is not None:
        return wav_response(audio)

    # Someone already asked for this exact sentence: wait for their result.
    shared = in_flight.get(key)
    if shared is not None:
        audio = await asyncio.shield(shared)
        if audio is not None:
            return wav_response(audio)

    future = asyncio.get_running_loop().create_future()
    in_flight[key] = future
    try:
        audio = await run_synthesis(key, http_request)
    except ValueError as err:
        future.set_result(None)
        raise HTTPException(400, str(err)) from err
    except BaseException:
        future.set_result(None)  # waiters fall back to doing it themselves
        raise
    finally:
        in_flight.pop(key, None)
    if not future.done():
        future.set_result(audio)
    if audio is None:
        return Response(status_code=499)  # the listener is gone; nobody reads this
    cache.put(key, audio)
    return wav_response(audio)


# Local runs without Docker can serve the frontend from here too. Mounted last so /api/* wins.
if SITE_DIR:
    app.mount("/", StaticFiles(directory=SITE_DIR, html=True), name="site")
