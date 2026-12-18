import base64
import binascii
import hmac
import json
import os
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import psycopg
from deepseek_harness import DeepSeekHarness
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

DEPLOY = Path(__file__).resolve().parent
MODEL = os.getenv("OPENROUTER_MODEL", "deepseek/deepseek-v4.1-flash")
WORKER_LOCK = 16448191


def connect():
    return psycopg.connect(os.environ["DATABASE_URL"], row_factory=dict_row, connect_timeout=5)


def literature(question):
    with TemporaryDirectory(prefix="aingstrom-") as directory:
        workspace = Path(directory)
        (workspace / "request.json").write_text(json.dumps({"question": question}), encoding="utf-8")
        with DeepSeekHarness(
            dsh_home=os.environ["DSH_HOME"],
            cwd=directory,
            provider="openrouter",
            model=MODEL,
            patches=(str(DEPLOY / "openrouter.patch.yml"),),
            request_timeout_seconds=600,
        ) as harness:
            session = harness.start_session()
            session.set_working_directory(directory)
            session.run("Call autosci_staging_literature exactly once, then stop.")
        state = json.loads((workspace / ".autosci/vault/active_memory.json").read_text(encoding="utf-8"))
        reviews = state.get("literatureReviews", [])
        if not reviews:
            failure = next((e["action"] for e in reversed(state["events"]) if e["type"] == "failure"), "missing_review")
            raise RuntimeError(f"review not accepted ({failure})")
        review = reviews[-1]
        papers = review["artifact"]["papers"]
        if review["question"] != question or review["guard"]["verdict"] not in {"Pass", "Warn"} or len(papers) < 3:
            raise ValueError("Invalid reviewed literature result")
        return review


def work():
    while True:
        try:
            with connect() as db:
                if not db.execute("SELECT pg_try_advisory_lock(%s) AS locked", (WORKER_LOCK,)).fetchone()["locked"]:
                    sleep(3)
                    continue
                db.execute("""
                    UPDATE runs SET status = CASE WHEN attempts < 2 THEN 'queued' ELSE 'failed' END,
                        error = CASE WHEN attempts < 2 THEN NULL ELSE 'Interrupted twice' END, updated_at = now()
                    WHERE status = 'running'
                """)
                db.commit()
                while True:
                    run = db.execute("""
                        UPDATE runs SET status = 'running', attempts = attempts + 1, updated_at = now()
                        WHERE id = (SELECT id FROM runs WHERE status = 'queued'
                                    ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
                        RETURNING id, question
                    """).fetchone()
                    db.commit()
                    if not run:
                        sleep(2)
                        continue
                    try:
                        review = literature(run["question"])
                    except Exception as error:
                        message = str(error) if isinstance(error, RuntimeError) and str(error).startswith("review not accepted") else type(error).__name__
                        print(f"Literature run {run['id']} failed: {message}", flush=True)
                        db.execute("UPDATE runs SET status='failed', error=%s, updated_at=now() WHERE id=%s", (message, run["id"]))
                    else:
                        db.execute("UPDATE runs SET status='completed', review=%s, updated_at=now() WHERE id=%s", (Jsonb(review), run["id"]))
                    db.commit()
        except psycopg.Error as error:
            print(f"Literature worker reconnecting: {type(error).__name__}", flush=True)
            sleep(3)


class Handler(BaseHTTPRequestHandler):
    def respond(self, status, payload, *, content_type="application/json", headers=None):
        body = json.dumps(payload, ensure_ascii=False, default=str).encode() if content_type == "application/json" else payload
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        value = self.headers.get("Authorization", "").removeprefix("Basic ")
        try:
            supplied = base64.b64decode(value, validate=True)
        except (ValueError, binascii.Error):
            supplied = b""
        expected = ("pilot:" + os.environ["AINGSTROM_STAGING_PASSWORD"]).encode()
        if hmac.compare_digest(supplied, expected):
            return True
        self.respond(HTTPStatus.UNAUTHORIZED, {"error": "Login required"},
                     headers={"WWW-Authenticate": 'Basic realm="Aingstrom staging", charset="UTF-8"'})
        return False

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/healthz":
            try:
                with connect() as db:
                    db.execute("SELECT 1 FROM runs LIMIT 1")
            except psycopg.Error:
                self.respond(HTTPStatus.SERVICE_UNAVAILABLE, {"status": "database_unavailable"})
            else:
                self.respond(HTTPStatus.OK, {"status": "ok"})
            return
        if not self.authorized():
            return
        if path == "/":
            self.respond(HTTPStatus.OK, (DEPLOY / "index.html").read_bytes(), content_type="text/html; charset=utf-8")
        elif path == "/api/workspace":
            with connect() as db:
                projects = db.execute("SELECT id, title FROM projects ORDER BY created_at").fetchall()
                chats = db.execute("SELECT id, project_id, title FROM chats ORDER BY created_at").fetchall()
            self.respond(HTTPStatus.OK, {"projects": projects, "chats": chats})
        elif path.startswith("/api/chats/") and path.endswith("/runs"):
            try:
                chat_id = UUID(path.split("/")[3])
            except ValueError:
                self.respond(HTTPStatus.NOT_FOUND, {"error": "Chat not found"})
                return
            with connect() as db:
                rows = db.execute("""
                    SELECT id, question, status, review, error FROM runs
                    WHERE chat_id=%s ORDER BY created_at, id
                """, (chat_id,)).fetchall()
            self.respond(HTTPStatus.OK, {"runs": rows})
        else:
            self.respond(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def do_POST(self):
        if not self.authorized():
            return
        if self.headers.get_content_type() != "application/json":
            self.respond(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "Expected JSON"})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 24000:
                raise ValueError("Invalid payload size")
            payload = json.loads(self.rfile.read(size))
            if not isinstance(payload, dict):
                raise ValueError("Expected object")
            path = urlsplit(self.path).path
            record_id = uuid4()
            with connect() as db:
                if path == "/api/projects":
                    title = text_field(payload, "title", 120)
                    db.execute("INSERT INTO projects(id,title) VALUES (%s,%s)", (record_id, title))
                elif path == "/api/chats":
                    title = text_field(payload, "title", 120)
                    project_id = UUID(text_field(payload, "project_id", 36))
                    db.execute("INSERT INTO chats(id,project_id,title) VALUES (%s,%s,%s)", (record_id, project_id, title))
                elif path == "/api/runs":
                    question = text_field(payload, "question", 4000)
                    chat_id = UUID(text_field(payload, "chat_id", 36))
                    db.execute("INSERT INTO runs(id,chat_id,question) VALUES (%s,%s,%s)", (record_id, chat_id, question))
                    print(f"Literature run queued: {record_id}", flush=True)
                else:
                    self.respond(HTTPStatus.NOT_FOUND, {"error": "Not found"})
                    return
            self.respond(HTTPStatus.CREATED, {"id": record_id})
        except (ValueError, psycopg.errors.ForeignKeyViolation):
            self.respond(HTTPStatus.BAD_REQUEST, {"error": "Check the submitted fields"})


def text_field(payload, key, limit):
    value = payload.get(key)
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= limit or "\x00" in value:
        raise ValueError(f"Invalid {key}")
    return value.strip()


def initialize_database():
    for attempt in range(20):
        try:
            with connect() as db:
                db.execute("SELECT pg_advisory_xact_lock(%s)", (WORKER_LOCK + 1,))
                db.execute((DEPLOY / "schema.sql").read_text(encoding="utf-8"))
            return
        except psycopg.OperationalError:
            if attempt == 19:
                raise
            sleep(2)


if __name__ == "__main__":
    for key in ("DATABASE_URL", "AINGSTROM_STAGING_PASSWORD", "OPENROUTER_API_KEY", "DSH_HOME"):
        if not os.getenv(key):
            raise SystemExit(f"Missing environment variable {key}")
    initialize_database()
    with ThreadingHTTPServer(("0.0.0.0", int(os.getenv("PORT", "8080"))), Handler) as server:
        Thread(target=work, daemon=True).start()
        if os.getenv("AINGSTROM_PILOT_CHECK") == "1":
            from pilot_check import verify

            Thread(target=verify, daemon=True).start()
        server.serve_forever()
