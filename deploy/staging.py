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
from urllib.parse import parse_qs, urlsplit
from urllib.request import urlopen
from uuid import UUID, uuid4

import psycopg
from deepseek_harness import DeepSeekHarness
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from library import LibraryIndex, list_papers, normalize_doi, save_paper

DEPLOY = Path(__file__).resolve().parent
BRAND = DEPLOY.parent / "Aingstrom"
BRAND_ASSETS = {
    "/brand/icon.svg": ("icon.svg", "image/svg+xml"),
    "/brand/nunito-latin.woff2": ("nunito-latin-wght-normal.woff2", "font/woff2"),
    "/brand/nunito-cyrillic.woff2": ("nunito-cyrillic-wght-normal.woff2", "font/woff2"),
}
MODEL = os.getenv("OPENROUTER_MODEL", "deepseek/deepseek-v4.1-flash")
WORKER_LOCK = 16448191
BENCHMARK_RUN = os.getenv("AINGSTROM_EXPERIMENT_RUN", "")
BENCHMARK_URL = "http://autosci-experiment.railway.internal:8080/bm25-rrf"


def connect():
    return psycopg.connect(os.environ["DATABASE_URL"], row_factory=dict_row, connect_timeout=5)


def research(question, kind, evidence=(), checkpoint=None, benchmark=None):
    with TemporaryDirectory(prefix="aingstrom-") as directory:
        workspace = Path(directory)
        (workspace / "request.json").write_text(
            json.dumps({"question": question, "kind": kind, "evidence": evidence, "resume": checkpoint is not None,
                        "stage": checkpoint["stage"] if checkpoint else "literature", "benchmark": benchmark}),
            encoding="utf-8",
        )
        memory = workspace / ".autosci/vault/active_memory.json"
        if checkpoint is not None:
            memory.parent.mkdir(parents=True)
            memory.write_text(json.dumps(checkpoint), encoding="utf-8")
        with DeepSeekHarness(
            dsh_home=os.environ["DSH_HOME"],
            cwd=directory,
            provider="openrouter",
            model=MODEL,
            patches=(str(DEPLOY / "openrouter.patch.yml"),),
            request_timeout_seconds=600,
            env={"DATABASE_URL": "", "AINGSTROM_STAGING_PASSWORD": ""},
        ) as harness:
            session = harness.start_session()
            session.set_working_directory(directory)
            session.run("Call autosci_staging_literature exactly once, then stop.")
        if kind == "library":
            return json.loads((workspace / "answer.json").read_text(encoding="utf-8"))
        state = json.loads(memory.read_text(encoding="utf-8"))
        if kind == "flow":
            return state
        reviews = state.get("literatureReviews", [])
        if not reviews:
            failure = next((e["action"] for e in reversed(state["events"]) if e["type"] == "failure"), "missing_review")
            raise RuntimeError(f"review not accepted ({failure})")
        review = reviews[-1]
        papers = review["artifact"]["papers"]
        if review["question"] != question or review["guard"]["verdict"] not in {"Pass", "Warn"} or len(papers) < 3:
            raise ValueError("Invalid reviewed literature result")
        return review


def continue_benchmark(db, run):
    checkpoint = run["review"]
    benchmark = run["benchmark"]
    for _ in range(7):
        stage = checkpoint["stage"]
        if stage == "done":
            return checkpoint
        if stage not in ("experiment", "writing", "rebuttal"):
            raise RuntimeError(f"SciFlow requested revision at {stage}")
        if stage == "experiment" and benchmark is None:
            with urlopen(BENCHMARK_URL, timeout=100) as response:
                benchmark = json.loads(response.read(120000))
            db.execute("UPDATE runs SET benchmark=%s WHERE id=%s", (Jsonb(benchmark), run["id"]))
            db.commit()
        checkpoint = research(run["question"], "flow", checkpoint=checkpoint, benchmark=benchmark)
        db.execute("UPDATE runs SET review=%s, updated_at=now() WHERE id=%s", (Jsonb(checkpoint), run["id"]))
        db.commit()
        if checkpoint["stage"] == stage:
            blocked = [event for event in checkpoint["events"] if event["type"] == "failure" and event["stage"] == stage]
            if len(blocked) >= 2:
                raise RuntimeError(f"SciFlow stopped at {stage}")
        if stage == "rebuttal" and checkpoint["stage"] == "experiment":
            raise RuntimeError("SciFlow requested a revised experiment")
    if checkpoint["stage"] == "done":
        return checkpoint
    raise RuntimeError("SciFlow reached the continuation step budget")


def work(library):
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
                        RETURNING id, chat_id, question, kind, review, benchmark
                    """).fetchone()
                    db.commit()
                    if not run:
                        sleep(2)
                        continue
                    try:
                        question, kind = run["question"], run["kind"]
                        if kind == "library":
                            project = db.execute("SELECT project_id FROM chats WHERE id=%s", (run["chat_id"],)).fetchone()
                            db.commit()
                            matches = library.search(connect, project["project_id"], question[:2000], excerpts_only=True)
                            evidence = [
                                {"id": hit["evidence_id"], "title": hit["title"], "text": hit["text"], "url": hit["sources"][0]}
                                for hit in matches if hit["sources"] and hit["text"]
                            ]
                            review = research(question, kind, evidence) if evidence else {"claims": []}
                        elif kind == "flow" and str(run["id"]) == BENCHMARK_RUN and run["review"]:
                            review = continue_benchmark(db, run)
                        elif kind == "flow":
                            review = run["review"]
                            for expected in ("ideation", "experiment"):
                                if review and review["stage"] in (expected, "experiment"):
                                    continue
                                for _ in range(2):
                                    review = research(question, kind, checkpoint=review)
                                    db.execute("UPDATE runs SET review=%s, updated_at=now() WHERE id=%s", (Jsonb(review), run["id"]))
                                    db.commit()
                                    if review["stage"] == expected:
                                        break
                                if review["stage"] != expected:
                                    raise RuntimeError(f"SciFlow stopped at {review['stage']}")
                        else:
                            review = research(question, kind)
                    except Exception as error:
                        message = str(error) if isinstance(error, RuntimeError) and str(error).startswith(("review not accepted", "SciFlow")) else type(error).__name__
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
        url = urlsplit(self.path)
        path = url.path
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
        elif path in BRAND_ASSETS:
            asset, media_type = BRAND_ASSETS[path]
            self.respond(HTTPStatus.OK, (BRAND / asset).read_bytes(), content_type=media_type)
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
                    SELECT id, question, status, review, error, kind FROM runs
                    WHERE chat_id=%s ORDER BY created_at, id
                """, (chat_id,)).fetchall()
            for row in rows:
                row["can_resume"] = (str(row["id"]) == BENCHMARK_RUN and row["status"] in ("completed", "failed")
                                     and (row["review"] or {}).get("stage") in ("experiment", "writing", "rebuttal"))
            self.respond(HTTPStatus.OK, {"runs": rows})
        elif path == "/api/library":
            params = parse_qs(url.query)
            try:
                project = UUID(params.get("project_id", [""])[0])
                query = params.get("q", [""])[0].strip()
                if len(query) > 2000:
                    raise ValueError("Query is too long")
                if query:
                    matches = self.server.library.search(connect, project, query)
                    self.respond(HTTPStatus.OK, {"matches": matches})
                else:
                    with connect() as db:
                        papers = list_papers(db, project)
                    self.respond(HTTPStatus.OK, {"papers": papers})
            except ValueError:
                self.respond(HTTPStatus.BAD_REQUEST, {"error": "Check the project or query"})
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
                    kind = payload.get("kind", "literature")
                    if kind not in ("literature", "library", "flow"):
                        raise ValueError("Invalid run type")
                    db.execute("INSERT INTO runs(id,chat_id,question,kind) VALUES (%s,%s,%s,%s)",
                               (record_id, chat_id, question, kind))
                    print(f"Literature run queued: {record_id}", flush=True)
                elif path == "/api/library":
                    project = UUID(text_field(payload, "project_id", 36))
                    run = UUID(text_field(payload, "run_id", 36))
                    doi = normalize_doi(text_field(payload, "doi", 2000))
                    if not doi:
                        raise ValueError("Invalid DOI")
                    created = save_paper(db, project, run, doi)
                elif path == "/api/runs/resume":
                    record_id = UUID(text_field(payload, "run_id", 36))
                    if str(record_id) != BENCHMARK_RUN:
                        raise ValueError("This checkpoint is not configured for the experiment runner")
                    resumed = db.execute("""
                        UPDATE runs SET status='queued', attempts=0, error=NULL, updated_at=now()
                        WHERE id=%s AND kind='flow' AND status IN ('completed','failed')
                        AND review->>'stage' IN ('experiment','writing','rebuttal') RETURNING id
                    """, (record_id,)).fetchone()
                    if not resumed:
                        raise ValueError("No resumable checkpoint")
                else:
                    self.respond(HTTPStatus.NOT_FOUND, {"error": "Not found"})
                    return
            if path == "/api/library":
                self.respond(HTTPStatus.CREATED if created else HTTPStatus.OK, {"doi": doi, "created": created})
            else:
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
    library = LibraryIndex()
    try:
        with ThreadingHTTPServer(("0.0.0.0", int(os.getenv("PORT", "8080"))), Handler) as server:
            server.library = library
            Thread(target=work, args=(library,), daemon=True).start()
            if os.getenv("AINGSTROM_PILOT_CHECK") == "1":
                from pilot_check import verify

                Thread(target=verify, daemon=True).start()
            server.serve_forever()
    finally:
        library.close()
