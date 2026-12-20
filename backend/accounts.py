"""User accounts and reading progress for the PDF audiobook reader.

Accounts let a listener pick up a book on any device. Only the reading *position* is kept:
which book (its file name, size and page count, so the same PDF is recognized again), the
page and sentence reached, speed and voices. The PDF itself never reaches the server.

Storage is one SQLite file (ACCOUNTS_DB, default data/accounts.db next to this file).
Passwords are hashed with scrypt; a signed-in browser holds a random session id in an
HttpOnly cookie, and only a hash of that id is stored.

Routes (all under /api):
    POST   /auth/register   {email, password, name?}  -> creates the account, signs in
    POST   /auth/login      {email, password}
    POST   /auth/check-email {email}  -> {"taken", "problem", "suggestion"}, for the sign-up form
    POST   /auth/logout
    GET    /auth/me         -> {"user": the signed-in user, or null}
    POST   /auth/password   {current, new} -> changes the password, signs out other devices
    POST   /auth/forgot     {email}        -> emails a password-reset link (always answers the same)
    POST   /auth/reset      {token, password} -> sets a new password from that link, signs in
    POST   /auth/delete     {password}     -> deletes the account and everything saved for it
    GET    /books           -> this user's books, most recently read first
    PUT    /books/progress  {key, title, pageCount, page, index, ...} -> saves a position
    DELETE /books/progress?key=...  -> forgets one book
"""

import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
from pathlib import Path

from fastapi import APIRouter, Cookie, HTTPException, Request, Response
from pydantic import BaseModel, Field

from email_check import email_problem, suggestion

HERE = Path(__file__).resolve().parent
DB_PATH = Path(os.environ.get("ACCOUNTS_DB", HERE / "data" / "accounts.db"))
SESSION_COOKIE = "audiobook_session"
SESSION_DAYS = 60
# Set COOKIE_SECURE=1 when the site is served over HTTPS, so the cookie never goes over plain HTTP.
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "").lower() in ("1", "true", "yes")
MAX_BOOKS_PER_USER = 500

router = APIRouter(prefix="/api")

# ---------- Database ----------

_local = threading.local()
_schema_lock = threading.Lock()
_schema_ready = False

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY,
    email      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name       TEXT NOT NULL DEFAULT '',
    password   TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS progress (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_key   TEXT NOT NULL,
    title      TEXT NOT NULL,
    page_count INTEGER NOT NULL,
    page       INTEGER NOT NULL,
    data       TEXT NOT NULL,       -- JSON: sentence index, speed, voices
    updated_at INTEGER NOT NULL,    -- milliseconds, from the browser's clock
    PRIMARY KEY (user_id, book_key)
);
CREATE INDEX IF NOT EXISTS progress_recent ON progress(user_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS password_resets (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
);
"""


def db() -> sqlite3.Connection:
    """One connection per thread (FastAPI runs plain `def` routes on a thread pool)."""
    global _schema_ready
    conn = getattr(_local, "conn", None)
    if conn is None:
        DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(DB_PATH, timeout=10, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=10000")
        _local.conn = conn
    if not _schema_ready:
        with _schema_lock:
            if not _schema_ready:
                conn.executescript(SCHEMA)
                _schema_ready = True
    return conn


# ---------- Passwords and sessions ----------

SCRYPT = {"n": 2**14, "r": 8, "p": 1, "dklen": 32}


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, **SCRYPT)
    return f"scrypt${salt.hex()}${digest.hex()}"


def check_password(password: str, stored: str) -> bool:
    try:
        _, salt, digest = stored.split("$")
        actual = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), **SCRYPT)
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(actual.hex(), digest)


# Checked against when the email is unknown, so a wrong email takes as long as a wrong password.
_DUMMY_HASH = hash_password(secrets.token_hex(8))


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _secure(request: Request) -> bool:
    """Mark the cookie Secure when the site is reached over HTTPS (or COOKIE_SECURE=1).
    On plain http (localhost, a home network) a Secure cookie would never be sent back."""
    proto = request.headers.get("x-forwarded-proto", request.url.scheme)
    return COOKIE_SECURE or proto == "https"


def start_session(response: Response, user_id: int, request: Request) -> None:
    token = secrets.token_urlsafe(32)
    expires = int(time.time()) + SESSION_DAYS * 86400
    conn = db()
    conn.execute("DELETE FROM sessions WHERE expires_at < ?", (int(time.time()),))
    conn.execute("INSERT INTO sessions VALUES (?, ?, ?)", (_token_hash(token), user_id, expires))
    response.set_cookie(
        SESSION_COOKIE, token, max_age=SESSION_DAYS * 86400, httponly=True,
        samesite="lax", secure=_secure(request), path="/",
    )


def end_session_cookie(response: Response, request: Request) -> None:
    response.delete_cookie(SESSION_COOKIE, path="/", httponly=True, samesite="lax", secure=_secure(request))


def current_user(token: str | None) -> sqlite3.Row:
    if not token:
        raise HTTPException(401, "not signed in")
    row = db().execute(
        "SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id "
        "WHERE token_hash = ? AND expires_at > ?",
        (_token_hash(token), int(time.time())),
    ).fetchone()
    if row is None:
        raise HTTPException(401, "not signed in")
    return row


def public_user(row: sqlite3.Row) -> dict:
    return {"email": row["email"], "name": row["name"] or row["email"].split("@")[0]}


# ---------- Slowing down password guessing ----------

_attempts: dict[str, list[float]] = {}
_attempts_lock = threading.Lock()
# Failed sign-ins (and reset requests) per address and email, per 15 minutes. The tests raise
# it (AUTH_MAX_FAILURES) because they sign in and out many times from one address.
MAX_FAILURES, WINDOW = int(os.environ.get("AUTH_MAX_FAILURES", "10") or 10), 15 * 60


def _limit_key(request: Request, email: str) -> str:
    ip = request.headers.get("x-real-ip") or (request.client.host if request.client else "?")
    return f"{ip}|{email.lower()}"


def _check_rate(key: str) -> None:
    now = time.time()
    with _attempts_lock:
        recent = [t for t in _attempts.get(key, []) if now - t < WINDOW]
        _attempts[key] = recent
        if len(recent) >= MAX_FAILURES:
            raise HTTPException(429, "Too many attempts. Wait a few minutes and try again.")


def _record_failure(key: str) -> None:
    with _attempts_lock:
        _attempts.setdefault(key, []).append(time.time())
        if len(_attempts) > 10000:  # don't grow forever
            _attempts.clear()


# ---------- Account routes ----------


class Register(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    password: str = Field(min_length=8, max_length=200)
    name: str = Field(default="", max_length=80)


class Login(BaseModel):
    email: str = Field(min_length=1, max_length=254)
    password: str = Field(min_length=1, max_length=200)


@router.post("/auth/register")
def register(body: Register, request: Request, response: Response):
    email = body.email.strip().lower()
    problem = email_problem(email)  # format, and whether the domain can receive mail
    if problem:
        raise HTTPException(400, problem)
    conn = db()
    try:
        cur = conn.execute(
            "INSERT INTO users (email, name, password, created_at) VALUES (?, ?, ?, ?)",
            (email, body.name.strip(), hash_password(body.password), int(time.time())),
        )
    except sqlite3.IntegrityError:
        raise HTTPException(409, "There is already an account with that email. Try signing in.") from None
    start_session(response, cur.lastrowid, request)
    return public_user(conn.execute("SELECT * FROM users WHERE id = ?", (cur.lastrowid,)).fetchone())


class EmailCheck(BaseModel):
    email: str = Field(min_length=1, max_length=254)


MAX_EMAIL_CHECKS = 60  # per address per 15 minutes, so the list of accounts can't be scraped


@router.post("/auth/check-email")
def check_email(body: EmailCheck, request: Request):
    """For the sign-up form: is the address usable, already taken, or a likely typo?"""
    key = _limit_key(request, "(email check)")
    with _attempts_lock:
        recent = [t for t in _attempts.get(key, []) if time.time() - t < WINDOW]
        if len(recent) >= MAX_EMAIL_CHECKS:
            raise HTTPException(429, "Too many checks. Wait a few minutes and try again.")
        _attempts[key] = recent + [time.time()]
    email = body.email.strip().lower()
    row = db().execute("SELECT 1 FROM users WHERE email = ?", (email,)).fetchone()
    return {
        "taken": row is not None,
        "problem": None if row else email_problem(email),
        "suggestion": suggestion(email),
    }


@router.post("/auth/login")
def login(body: Login, request: Request, response: Response):
    email = body.email.strip().lower()
    key = _limit_key(request, email)
    _check_rate(key)
    row = db().execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
    if not check_password(body.password, row["password"] if row else _DUMMY_HASH) or row is None:
        _record_failure(key)
        raise HTTPException(401, "Wrong email or password.")
    start_session(response, row["id"], request)
    return public_user(row)


@router.post("/auth/logout")
def logout(request: Request, response: Response, audiobook_session: str | None = Cookie(default=None)):
    if audiobook_session:
        db().execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(audiobook_session),))
    end_session_cookie(response, request)
    return {"ok": True}


@router.get("/auth/me")
def me(audiobook_session: str | None = Cookie(default=None)):
    """{"user": {...}} when signed in, {"user": null} when not (not an error)."""
    try:
        return {"user": public_user(current_user(audiobook_session))}
    except HTTPException:
        return {"user": None}


class ChangePassword(BaseModel):
    current: str = Field(min_length=1, max_length=200)
    new: str = Field(min_length=8, max_length=200)


class DeleteAccount(BaseModel):
    password: str = Field(min_length=1, max_length=200)


def _confirm_password(user: sqlite3.Row, password: str, request: Request) -> None:
    key = _limit_key(request, user["email"])
    _check_rate(key)
    if not check_password(password, user["password"]):
        _record_failure(key)
        raise HTTPException(403, "That password isn't right.")


@router.post("/auth/password")
def change_password(body: ChangePassword, request: Request, response: Response,
                    audiobook_session: str | None = Cookie(default=None)):
    user = current_user(audiobook_session)
    _confirm_password(user, body.current, request)
    conn = db()
    conn.execute("UPDATE users SET password = ? WHERE id = ?", (hash_password(body.new), user["id"]))
    conn.execute("DELETE FROM sessions WHERE user_id = ?", (user["id"],))  # other devices sign in again
    start_session(response, user["id"], request)  # this one stays signed in
    return {"ok": True}


@router.post("/auth/delete")
def delete_account(body: DeleteAccount, request: Request, response: Response,
                   audiobook_session: str | None = Cookie(default=None)):
    user = current_user(audiobook_session)
    _confirm_password(user, body.password, request)
    db().execute("DELETE FROM users WHERE id = ?", (user["id"],))  # sessions and progress cascade
    end_session_cookie(response, request)
    return {"ok": True}


# ---------- Forgotten passwords ----------
# A one-time link, valid for an hour. With SMTP settings it is emailed; without them (a
# home server with no email account) it is written to the server log for the operator.

import logging
import smtplib
from email.message import EmailMessage

log = logging.getLogger("accounts")
RESET_MINUTES = 60
SMTP_HOST = os.environ.get("SMTP_HOST", "")
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587") or 587)
SMTP_USER = os.environ.get("SMTP_USER", "")
SMTP_PASSWORD = os.environ.get("SMTP_PASSWORD", "")
SMTP_FROM = os.environ.get("SMTP_FROM", SMTP_USER)
# The address in emailed links. Required for email: building links from the request's Host
# header would let anyone send people links to a look-alike site.
SITE_URL = os.environ.get("SITE_URL", "").rstrip("/")


class Forgot(BaseModel):
    email: str = Field(min_length=1, max_length=254)


class Reset(BaseModel):
    token: str = Field(min_length=20, max_length=200)
    password: str = Field(min_length=8, max_length=200)


def _send_reset(email: str, link: str) -> None:
    if not (SMTP_HOST and SITE_URL):
        # No email set up: the operator finds the link in `docker compose logs backend`.
        log.warning("Password reset requested; email isn't set up, so here is the link to pass on: %s", link)
        return
    message = EmailMessage()
    message["Subject"] = "Reset your ReadAloud password"
    message["From"] = SMTP_FROM
    message["To"] = email
    message.set_content(
        "Someone asked to reset the password for your ReadAloud account.\n\n"
        f"Choose a new password here (the link works for {RESET_MINUTES} minutes, once):\n{link}\n\n"
        "If it wasn't you, ignore this email; your password stays the same."
    )
    try:
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=15) as smtp:
            smtp.starttls()
            if SMTP_USER:
                smtp.login(SMTP_USER, SMTP_PASSWORD)
            smtp.send_message(message)
    except (OSError, smtplib.SMTPException) as err:
        log.error("Could not send a password reset email: %s", type(err).__name__)


@router.post("/auth/forgot")
def forgot_password(body: Forgot, request: Request):
    email = body.email.strip().lower()
    key = _limit_key(request, "(reset)")
    _check_rate(key)
    _record_failure(key)  # every request counts: at most MAX_FAILURES per 15 minutes
    row = db().execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
    if row:
        token = secrets.token_urlsafe(32)
        conn = db()
        conn.execute("DELETE FROM password_resets WHERE user_id = ? OR expires_at < ?", (row["id"], int(time.time())))
        conn.execute("INSERT INTO password_resets VALUES (?, ?, ?)",
                     (_token_hash(token), row["id"], int(time.time()) + RESET_MINUTES * 60))
        base = SITE_URL or f"{request.headers.get('x-forwarded-proto', request.url.scheme)}://{request.headers.get('host', '')}"
        _send_reset(email, f"{base}/?reset={token}")
    # The same answer either way, so this can't be used to find out who has an account.
    return {"ok": True}


@router.post("/auth/reset")
def reset_password(body: Reset, request: Request, response: Response):
    key = _limit_key(request, "(reset token)")
    _check_rate(key)
    conn = db()
    row = conn.execute("SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?",
                       (_token_hash(body.token), int(time.time()))).fetchone()
    if row is None:
        _record_failure(key)
        raise HTTPException(400, "This reset link has expired or was already used. Ask for a new one.")
    conn.execute("DELETE FROM password_resets WHERE user_id = ?", (row["user_id"],))
    conn.execute("UPDATE users SET password = ? WHERE id = ?", (hash_password(body.password), row["user_id"]))
    conn.execute("DELETE FROM sessions WHERE user_id = ?", (row["user_id"],))  # sign out everywhere
    start_session(response, row["user_id"], request)
    return public_user(conn.execute("SELECT * FROM users WHERE id = ?", (row["user_id"],)).fetchone())


# ---------- Reading progress ----------


class Progress(BaseModel):
    key: str = Field(min_length=1, max_length=600)  # file name | size | page count
    title: str = Field(min_length=1, max_length=300)
    pageCount: int = Field(ge=0, le=100000)
    page: int = Field(ge=0, le=100000)
    index: int = Field(ge=0, le=10_000_000)
    rate: float = Field(default=1.0, ge=0.5, le=2.0)
    voices: dict[str, str] = Field(default_factory=dict)
    naturalVoiceName: str | None = Field(default=None, max_length=40)
    savedAt: int = Field(ge=0)  # milliseconds; the newer of two saves wins


def book_out(row: sqlite3.Row) -> dict:
    data = json.loads(row["data"])
    return {
        "key": row["book_key"], "title": row["title"], "pageCount": row["page_count"],
        "page": row["page"], "savedAt": row["updated_at"], **data,
    }


@router.get("/books")
def list_books(audiobook_session: str | None = Cookie(default=None)):
    user = current_user(audiobook_session)
    rows = db().execute(
        "SELECT * FROM progress WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?",
        (user["id"], MAX_BOOKS_PER_USER),
    ).fetchall()
    return [book_out(r) for r in rows]


@router.put("/books/progress")
def save_progress(body: Progress, audiobook_session: str | None = Cookie(default=None)):
    user = current_user(audiobook_session)
    if len(body.voices) > 10 or any(len(k) > 10 or len(v) > 200 for k, v in body.voices.items()):
        raise HTTPException(400, "too many voices")
    data = json.dumps({"index": body.index, "rate": body.rate, "voices": body.voices,
                       "naturalVoiceName": body.naturalVoiceName})
    # An older save (from a device that was offline, say) never overwrites a newer one.
    db().execute(
        "INSERT INTO progress VALUES (?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT (user_id, book_key) DO UPDATE SET title = excluded.title, "
        "page_count = excluded.page_count, page = excluded.page, data = excluded.data, "
        "updated_at = excluded.updated_at WHERE excluded.updated_at >= progress.updated_at",
        (user["id"], body.key, body.title, body.pageCount, body.page, data, body.savedAt),
    )
    return {"ok": True}


@router.delete("/books/progress")
def forget_book(key: str, audiobook_session: str | None = Cookie(default=None)):
    user = current_user(audiobook_session)
    db().execute("DELETE FROM progress WHERE user_id = ? AND book_key = ?", (user["id"], key))
    return {"ok": True}
