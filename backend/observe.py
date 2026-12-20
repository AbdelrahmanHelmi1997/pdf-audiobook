"""Privacy-friendly analytics and error logging.

Analytics: the browser reports a few named events ("sample_played", "pdf_opened", ...).
The server keeps only a count per event per day. Nothing that identifies anyone is stored:
no IP address, no cookie, no user id, no book name, no user agent.

Errors: unhandled server errors are logged with the route (never the query string, which
can hold a reset token), the error type and the traceback. Browser errors reported by the
page are logged with the message (emails and long digit runs blanked out), the script
file name and line. Request bodies (sentences, passwords) are never logged.

Routes:
    POST /api/event         {name}                    -> counts it for today
    POST /api/client-error  {message, source, line}   -> logs it
    GET  /api/stats         (Authorization: Bearer $STATS_TOKEN) -> daily counts, last 90 days
"""

import logging
import os
import re
import threading
import time
import traceback
from datetime import datetime, timezone

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from accounts import db

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("readaloud")

router = APIRouter(prefix="/api")

EVENTS = {
    "sample_played", "pdf_opened", "pdf_failed", "ocr_started", "account_created",
    "voice_fallback", "sleep_timer_set", "app_installed",
}
STATS_TOKEN = os.environ.get("STATS_TOKEN", "")

_schema_ready = False
_schema_lock = threading.Lock()


def _db():
    global _schema_ready
    conn = db()
    if not _schema_ready:
        with _schema_lock:
            conn.execute(
                "CREATE TABLE IF NOT EXISTS event_counts ("
                " day TEXT NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL,"
                " PRIMARY KEY (day, name))"
            )
            _schema_ready = True
    return conn


# A small in-memory limit per address, so a script can't inflate the counts or fill the
# log. Addresses are only held in memory for a minute and never written anywhere.
_hits: dict[str, list[float]] = {}
_hits_lock = threading.Lock()


def _allow(request: Request, kind: str, per_minute: int) -> bool:
    ip = request.headers.get("x-real-ip") or (request.client.host if request.client else "?")
    key, now = f"{kind}|{ip}", time.time()
    with _hits_lock:
        recent = [t for t in _hits.get(key, []) if now - t < 60]
        if len(recent) >= per_minute:
            _hits[key] = recent
            return False
        _hits[key] = recent + [now]
        if len(_hits) > 5000:
            _hits.clear()
    return True


class Event(BaseModel):
    name: str = Field(min_length=1, max_length=40)


@router.post("/event")
def count_event(body: Event, request: Request):
    if body.name not in EVENTS:
        raise HTTPException(400, "unknown event")
    if _allow(request, "event", 60):
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        _db().execute(
            "INSERT INTO event_counts VALUES (?, ?, 1) "
            "ON CONFLICT (day, name) DO UPDATE SET count = count + 1",
            (day, body.name),
        )
    return {"ok": True}


@router.get("/stats")
def stats(request: Request):
    if not STATS_TOKEN or request.headers.get("authorization", "") != f"Bearer {STATS_TOKEN}":
        raise HTTPException(404, "Not Found")
    rows = _db().execute(
        "SELECT day, name, count FROM event_counts WHERE day >= date('now', '-90 days') ORDER BY day DESC, name"
    ).fetchall()
    return [dict(r) for r in rows]


class ClientError(BaseModel):
    message: str = Field(default="", max_length=2000)
    source: str = Field(default="", max_length=500)
    line: int = Field(default=0, ge=0, le=10_000_000)


EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
DIGITS = re.compile(r"\d{6,}")


def _clean(text: str, limit: int = 300) -> str:
    text = EMAIL.sub("[email]", text)
    text = DIGITS.sub("[number]", text)
    return " ".join(text.split())[:limit]


@router.post("/client-error")
def client_error(body: ClientError, request: Request):
    if _allow(request, "client-error", 10):
        source = body.source.split("?")[0].split("#")[0].rsplit("/", 1)[-1]  # just the file name
        log.warning("browser error: %s (%s:%d)", _clean(body.message), _clean(source, 80), body.line)
    return {"ok": True}


class LogServerErrors:
    """ASGI middleware: log unhandled errors (route + type + traceback, never the request body
    or query string) and answer with a plain 500. Written as plain ASGI so it passes the
    connection through untouched (the speech route watches it to notice listeners leaving)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        status = {"code": 0}

        async def watch(message):
            if message["type"] == "http.response.start":
                status["code"] = message["status"]
            await send(message)

        def route():
            return getattr(scope.get("route"), "path", scope.get("path", "?"))

        try:
            await self.app(scope, receive, watch)
        except Exception as err:  # noqa: BLE001 (every unhandled error gets logged and answered)
            log.error("server error on %s %s: %s\n%s", scope.get("method"), route(), type(err).__name__,
                      "".join(traceback.format_exception(err)).strip())
            if status["code"] == 0:  # nothing sent yet: answer properly
                await JSONResponse({"detail": "Something went wrong on the server."}, status_code=500)(scope, receive, send)
            return
        if status["code"] >= 500 and status["code"] != 503:  # 503 = "busy, retry": expected
            log.error("server answered %d on %s %s", status["code"], scope.get("method"), route())
