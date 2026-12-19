import re
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import RLock
from urllib.parse import quote, unquote, urlsplit

from autosci_ltkg.models import Search, Snapshot
from autosci_ltkg.store import TenantStore, digest
from psycopg.types.json import Jsonb

DOI = re.compile(r"10\.\d{4,9}/[^\s]+", re.IGNORECASE)


def normalize_doi(value):
    parsed = urlsplit(value)
    if parsed.scheme or parsed.netloc:
        if parsed.scheme != "https" or parsed.hostname not in {"doi.org", "dx.doi.org"} or parsed.username or parsed.password:
            return None
        value = unquote(parsed.path.lstrip("/"))
    return value.casefold() if len(value) <= 500 and DOI.fullmatch(value) else None


def save_paper(db, project_id, run_id, doi):
    project = db.execute("SELECT id FROM projects WHERE id=%s FOR UPDATE", (project_id,)).fetchone()
    if not project:
        raise ValueError("Project not found")
    run = db.execute("""
        SELECT runs.review FROM runs JOIN chats ON chats.id = runs.chat_id
        WHERE runs.id=%s AND chats.project_id=%s AND runs.status='completed' AND runs.kind='literature'
    """, (run_id, project_id)).fetchone()
    if not run:
        raise ValueError("Accepted review not found")
    review = run["review"]
    trust = review["guard"]["verdict"]
    if trust not in {"Pass", "Warn"}:
        raise ValueError("Review was not accepted")
    original = next((p for p in review["artifact"]["papers"] if normalize_doi(p["url"]) == doi), None)
    if not original:
        raise ValueError("DOI not found in the review")
    existing = db.execute("SELECT 1 FROM library_papers WHERE project_id=%s AND doi=%s", (project_id, doi)).fetchone()
    if existing:
        return False
    count = db.execute("SELECT count(*) AS total FROM library_papers WHERE project_id=%s", (project_id,)).fetchone()["total"]
    if count >= 1000:
        raise ValueError("Project library limit reached")
    paper = {key: original[key] for key in ("title", "excerpt", "findings")}
    paper.update(id=digest(doi), url="https://doi.org/" + quote(doi, safe="/"), trust=trust)
    db.execute("INSERT INTO library_papers(project_id,doi,source_run_id,paper) VALUES (%s,%s,%s,%s)",
               (project_id, doi, run_id, Jsonb(paper)))
    return True


def list_papers(db, project_id):
    return db.execute("""
        SELECT doi, source_run_id, paper FROM library_papers
        WHERE project_id=%s ORDER BY doi
    """, (project_id,)).fetchall()


class LibraryIndex:
    def __init__(self):
        self.directory = TemporaryDirectory(prefix="aingstrom-library-")
        self.store = TenantStore(Path(self.directory.name) / "library.lbug")
        self.lock = RLock()

    def search(self, connect, project_id, query, *, excerpts_only=False):
        with self.lock:
            with connect() as db:
                rows = list_papers(db, project_id)
            project = str(project_id)
            snapshot = Snapshot(title="Project library", revision=len(rows),
                                papers=[row["paper"] for row in rows], artifacts=[])
            self.store.sync(project, snapshot)
            matches = self.store.search(Search(query=query, limit=8), project_id=project)
            if excerpts_only:
                excerpts = {row["paper"]["url"]: row["paper"]["excerpt"] for row in rows}
                for match in matches:
                    match["text"] = next((excerpts[url][:3500] for url in match["sources"] if url in excerpts), "")
            return matches

    def close(self):
        self.store.close()
        self.directory.cleanup()
