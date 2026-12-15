"""Kokoro text-to-speech server for the PDF audiobook reader.

Serves the static site and one endpoint, POST /api/tts, that turns an English sentence
into speech. Run locally from the repository root:

    uvicorn server.app:app --port 8000
"""

import asyncio
import io
import os
import wave
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles
from kokoro_onnx import Kokoro
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent.parent
MODEL_DIR = Path(os.environ.get("KOKORO_MODEL_DIR", ROOT / "server" / "models"))
MODEL_FILE = os.environ.get("KOKORO_MODEL_FILE", "kokoro-v1.0.onnx")
VOICES_FILE = os.environ.get("KOKORO_VOICES_FILE", "voices-v1.0.bin")
SITE_DIR = Path(os.environ.get("SITE_DIR", ROOT))

MAX_TEXT_LENGTH = 1500  # characters; the reader sends one sentence at a time
MIN_SPEED, MAX_SPEED = 0.5, 2.0

# The server has few CPU cores: synthesize one sentence at a time and queue the rest.
synthesis_lock = asyncio.Lock()
kokoro: Kokoro | None = None
voices: set[str] = set()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global kokoro, voices
    # Containers often see all of the host's cores but may only use a few; too many threads
    # then makes synthesis many times slower. KOKORO_THREADS matches it to the real CPU share.
    options = ort.SessionOptions()
    options.intra_op_num_threads = int(os.environ.get("KOKORO_THREADS", "0"))  # 0 = onnxruntime decides
    options.inter_op_num_threads = 1
    session = ort.InferenceSession(str(MODEL_DIR / MODEL_FILE), options, providers=["CPUExecutionProvider"])
    kokoro = Kokoro.from_session(session, str(MODEL_DIR / VOICES_FILE))
    voices = set(kokoro.get_voices())
    kokoro.create("Hello there.", voice="af_heart", speed=1.0, lang="en-us")  # warm up
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


class SpeechRequest(BaseModel):
    text: str = Field(min_length=1, max_length=MAX_TEXT_LENGTH)
    voice: str = "af_heart"
    speed: float = Field(default=1.0, ge=MIN_SPEED, le=MAX_SPEED)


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


@app.get("/api/health")
async def health():
    return {"ok": kokoro is not None}


@app.post("/api/tts")
async def tts(request: SpeechRequest):
    if request.voice not in voices:
        raise HTTPException(400, f"unknown voice: {request.voice}")
    text = request.text.strip()
    if not text:
        raise HTTPException(400, "empty text")
    async with synthesis_lock:
        samples, sample_rate = await run_in_threadpool(
            kokoro.create, text, voice=request.voice, speed=request.speed, lang="en-us"
        )
    return Response(to_wav(samples, sample_rate), media_type="audio/wav", headers={"Cache-Control": "no-store"})


# The site itself (index.html, css/, js/). Mounted last so /api/* wins.
app.mount("/", StaticFiles(directory=SITE_DIR, html=True), name="site")
