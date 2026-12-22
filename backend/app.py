"""Kokoro text-to-speech backend for the PDF audiobook reader.

POST /api/tts turns an English sentence into speech (GET /api/health says
when the model is loaded). Accounts and saved reading positions live in
accounts.py under /api/auth and /api/books. The frontend container proxies /api/ here. To run it without
Docker, from this folder (SITE_DIR also serves the frontend, so one process is enough):

    SITE_DIR=../frontend uvicorn app:app --port 8000

How it stays fast with several listeners:
- One shared ONNX session, run by KOKORO_WORKERS synthesis threads in parallel, each using
  KOKORO_THREADS CPU cores. Both default to values worked out from the CPUs the container
  may really use.
- Two listeners asking for the same sentence at once share one synthesis. Nothing is kept
  afterwards: no text or audio is cached, written to disk or logged (an optional in-memory
  cache can be turned on with KOKORO_CACHE_MB).
- Sentences someone is waiting to hear ("now") go before read-ahead ones, and workers are
  shared fairly between listeners.
- Requests whose listener has gone (skipped ahead, closed the tab) are dropped before any
  work is done. When too many are waiting the server says "busy" (503) at once instead of
  letting everyone time out, turning away read-ahead long before "now" requests.
"""

import asyncio
import logging
import io
import math
import os
import threading
import time
import wave
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal

import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from kokoro_onnx import Kokoro
from phonemizer.backend import EspeakBackend
from pydantic import BaseModel, Field

from accounts import router as accounts_router
from observe import LogServerErrors, router as observe_router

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
# Measured on this model: one sentence gets faster with more threads up to ~8 and slower
# after that. With 4 CPUs, 1 worker x 4 threads beat 2 x 2 both for one sentence (0.19x vs
# 0.31x real time) and for several at once (0.18x vs 0.23x). So: one worker per 8 cores
# (rounded up, so no worker gets more than 8 threads: 4 cores -> 1 x 4, 14 cores -> 2 x 7).
WORKERS = int_env("KOKORO_WORKERS", max(1, math.ceil(CPUS / 8)))
THREADS = int_env("KOKORO_THREADS", max(1, CPUS // WORKERS))
MAX_WAITING = int_env("KOKORO_MAX_QUEUE", 64)  # requests waiting for a worker before 503s
# Read-ahead requests are turned away much sooner, so a busy server spends its time on
# sentences people are waiting to hear right now.
MAX_WAITING_AHEAD = int_env("KOKORO_MAX_QUEUE_AHEAD", WORKERS * 3)
# Off by default: the site promises that English sentences are not stored, so finished audio
# (and the text it was made from) is dropped as soon as it is sent. Opt in with KOKORO_CACHE_MB.
CACHE_BYTES = int_env("KOKORO_CACHE_MB", 0) * 1024 * 1024
# One log line per sentence with timings and sizes only (never the text): KOKORO_LOG_TIMING=0 turns it off.
LOG_TIMING = os.environ.get("KOKORO_LOG_TIMING", "1").strip() != "0"
timing_log = logging.getLogger("readaloud.tts")

kokoro: Kokoro | None = None
voices: set[str] = set()
executor: ThreadPoolExecutor | None = None

# espeak (text -> phonemes) is not thread-safe, but it takes well under a millisecond per
# sentence, so one lock around it costs nothing. Its backends are made once and reused.
phonemizer_lock = threading.Lock()
# espeak's "words count mismatch" warning fires for ordinary sentences and says nothing useful.
quiet_log = logging.getLogger("readaloud.phonemizer")
quiet_log.setLevel(logging.ERROR)
phonemizers: dict[str, EspeakBackend] = {}


def phonemize(text: str, lang: str) -> str:
    with phonemizer_lock:
        backend = phonemizers.get(lang)
        if backend is None:
            backend = phonemizers[lang] = EspeakBackend(lang, preserve_punctuation=True, with_stress=True, logger=quiet_log)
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


NOW, AHEAD = 0, 1  # request priorities: a sentence someone is waiting to hear / read-ahead


class Ticket:
    """One request waiting for (or holding) a worker."""

    _next = 0

    def __init__(self, priority: int, client: str):
        self.priority = priority
        self.client = client
        Ticket._next += 1
        self.order = Ticket._next
        self.granted: asyncio.Future = asyncio.get_running_loop().create_future()


class Scheduler:
    """Hands free workers to waiting requests: "now" before read-ahead, then the listener
    with the fewest sentences in progress (so one busy listener can't crowd out the
    others), then first come first served."""

    def __init__(self, workers: int):
        self.free = workers
        self.waiting: list[Ticket] = []
        self.active: dict[str, int] = {}  # client -> sentences being made for them

    def count_waiting(self, priority: int | None = None) -> int:
        return sum(1 for t in self.waiting if priority is None or t.priority == priority)

    def _grant(self, ticket: Ticket) -> None:
        self.active[ticket.client] = self.active.get(ticket.client, 0) + 1
        ticket.granted.set_result(True)

    async def acquire(self, ticket: Ticket) -> None:
        if self.free > 0 and not self.waiting:
            self.free -= 1
            self._grant(ticket)
            return
        self.waiting.append(ticket)
        try:
            await ticket.granted
        except asyncio.CancelledError:
            if ticket in self.waiting:
                self.waiting.remove(ticket)
            elif ticket.granted.done():
                self.release(ticket)  # granted just as we were cancelled: pass it on
            raise

    def release(self, ticket: Ticket) -> None:
        count = self.active.get(ticket.client, 1) - 1
        if count:
            self.active[ticket.client] = count
        else:
            self.active.pop(ticket.client, None)
        if self.waiting:
            best = min(self.waiting, key=lambda t: (t.priority, self.active.get(t.client, 0), t.order))
            self.waiting.remove(best)
            self._grant(best)
        else:
            self.free += 1


cache = AudioCache(CACHE_BYTES)
scheduler: Scheduler | None = None
# key -> (result shared with identical requests, the ticket making it)
in_flight: dict[tuple, tuple[asyncio.Future, Ticket]] = {}


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global kokoro, voices, executor, scheduler
    options = ort.SessionOptions()
    options.intra_op_num_threads = THREADS
    options.inter_op_num_threads = 1
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    # One session is shared by all workers (onnxruntime allows concurrent run() calls).
    session = ort.InferenceSession(str(MODEL_DIR / MODEL_FILE), options, providers=["CPUExecutionProvider"])
    kokoro = Kokoro.from_session(session, str(MODEL_DIR / VOICES_FILE))
    voices = set(kokoro.get_voices())
    executor = ThreadPoolExecutor(max_workers=WORKERS, thread_name_prefix="tts")
    scheduler = Scheduler(WORKERS)
    print(f"kokoro: {CPUS} CPUs, {WORKERS} workers x {THREADS} threads, cache {CACHE_BYTES >> 20} MB", flush=True)
    synthesize("Hello there.", "af_heart", 1.0)  # warm up (both accents)
    synthesize("Hello there.", "bf_emma", 1.0)
    yield
    executor.shutdown(wait=False, cancel_futures=True)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.include_router(accounts_router)  # accounts and reading progress (accounts.py)
app.include_router(observe_router)  # event counts and error reports (observe.py)
app.add_middleware(LogServerErrors)



class SpeechRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT_LENGTH)
    voice: str = "af_heart"
    speed: float = Field(default=1.0, ge=MIN_SPEED, le=MAX_SPEED)
    priority: Literal["now", "ahead"] = "now"


def wav_response(audio: bytes) -> Response:
    return Response(audio, media_type="audio/wav", headers={"Cache-Control": "no-store"})


@app.get("/api/health")
async def health():
    return {
        "ok": kokoro is not None,
        "workers": WORKERS,
        "threads": THREADS,
        "model": MODEL_FILE,
        "waiting": scheduler.count_waiting() if scheduler else 0,
    }


def client_id(http_request: Request) -> str:
    """Who is asking: the browser tab's id, else the address it came from."""
    return (
        http_request.headers.get("x-client-id")
        or http_request.headers.get("x-real-ip")
        or (http_request.client.host if http_request.client else "unknown")
    )[:64]


def busy() -> HTTPException:
    return HTTPException(503, "busy", headers={"Retry-After": "1"})


async def wait_for_disconnect(http_request: Request) -> None:
    """Returns when the listener closes the connection (the body has already been read)."""
    while (await http_request.receive())["type"] != "http.disconnect":
        pass


async def run_synthesis(key: tuple, ticket: Ticket, http_request: Request) -> bytes | None:
    """Waits for a worker, then synthesizes. None if the listener left while waiting."""
    queued_at = time.perf_counter()
    acquire = asyncio.create_task(scheduler.acquire(ticket))
    gone = asyncio.create_task(wait_for_disconnect(http_request))
    try:
        await asyncio.wait({acquire, gone}, return_when=asyncio.FIRST_COMPLETED)
    except BaseException:
        acquire.cancel()
        raise
    finally:
        listener_left = gone.done() and not gone.cancelled()
        gone.cancel()
    if not acquire.done():
        acquire.cancel()  # leaves the queue (or passes on a worker granted meanwhile)
        return None  # skipped or closed while waiting: no CPU spent on it
    acquire.result()
    if listener_left:
        scheduler.release(ticket)
        return None
    try:
        text, voice, speed = key
        started = time.perf_counter()
        audio = await asyncio.get_running_loop().run_in_executor(executor, synthesize, text, voice, speed)
        if LOG_TIMING:
            took = time.perf_counter() - started
            audio_seconds = (len(audio) - 44) / 2 / 24000  # 16-bit mono WAV at 24 kHz
            timing_log.info(
                "%s: %d chars -> %.1f s audio in %.2f s (%.2fx real time), waited %.2f s for a worker",
                "now" if ticket.priority == NOW else "ahead", len(text), audio_seconds, took,
                took / audio_seconds if audio_seconds else 0, started - queued_at,
            )
        return audio
    finally:
        scheduler.release(ticket)


@app.post("/api/tts")
async def tts(request: SpeechRequest, http_request: Request):
    if request.voice not in voices:
        raise HTTPException(400, f"unknown voice: {request.voice}")
    text = " ".join(request.text.split())
    if not text:
        raise HTTPException(400, "empty text")
    key = (text, request.voice, round(request.speed, 2))
    priority = NOW if request.priority == "now" else AHEAD

    audio = cache.get(key)
    if audio is not None:
        return wav_response(audio)

    # This exact sentence is already queued or being made: share it. A "now" request
    # moves a queued read-ahead of the same sentence to the front.
    shared = in_flight.get(key)
    if shared is not None:
        future, ticket = shared
        if priority == NOW:
            ticket.priority = NOW
        audio = await asyncio.shield(future)
        if audio is not None:
            return wav_response(audio)

    if priority == AHEAD and scheduler.count_waiting() >= MAX_WAITING_AHEAD:
        raise busy()
    if scheduler.count_waiting(NOW) >= MAX_WAITING:
        raise busy()

    future = asyncio.get_running_loop().create_future()
    ticket = Ticket(priority, client_id(http_request))
    in_flight[key] = (future, ticket)
    try:
        audio = await run_synthesis(key, ticket, http_request)
    except ValueError as err:
        future.set_result(None)
        raise HTTPException(400, str(err)) from err
    except BaseException:
        future.set_result(None)  # waiters fall back to doing it themselves
        raise
    finally:
        if in_flight.get(key, (None,))[0] is future:
            del in_flight[key]
    if not future.done():
        future.set_result(audio)
    if audio is None:
        return Response(status_code=499)  # the listener is gone; nobody reads this
    cache.put(key, audio)
    return wav_response(audio)


# Local runs without Docker can serve the frontend from here too. Mounted last so /api/* wins.
if SITE_DIR:
    app.mount("/", StaticFiles(directory=SITE_DIR, html=True), name="site")
