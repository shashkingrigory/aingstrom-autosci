import hashlib
import json
import math
import os
import re
from pathlib import Path
from threading import RLock

import ladybug as lb
from llama_index.core.retrievers import BaseRetriever
from llama_index.core.schema import NodeWithScore, TextNode
from llama_index.graph_stores.ladybug import LadybugPropertyGraphStore

_dll_dir = os.environ.get("AUTOSCI_LTKG_DLL_DIR")
_dll_handle = os.add_dll_directory(_dll_dir) if os.name == "nt" and _dll_dir else None


class RevisionConflict(Exception):
    pass


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def evidence_fingerprint(project, evidence, title, content, trust, urls):
    record = [project, evidence, title, content, trust, sorted(filter(None, urls))]
    return digest(json.dumps(record, ensure_ascii=False, separators=(",", ":")))


def terms(text):
    return set(re.findall(r"[^\W_]+", text.casefold()))


def cosine(left, right):
    if not left or len(left) != len(right):
        return 0.0
    scale = math.hypot(*left) * math.hypot(*right)
    return sum(a * b for a, b in zip(left, right)) / scale if scale else 0.0


class EvidenceRetriever(BaseRetriever):
    def __init__(self, rows, limit, vector, diverse):
        super().__init__()
        self.rows, self.limit, self.vector, self.diverse = rows, limit, vector, diverse

    def _retrieve(self, query_bundle):
        wanted = terms(query_bundle.query_str)
        ranked = []
        for row in self.rows:
            text = row["content"]
            related = " ".join(filter(None, (row["method"], row["concept"], *row["entities"])))
            searchable = terms(f'{row["title"]} {related} {text}')
            lexical = len(wanted & searchable) / max(1, len(wanted))
            semantic = max(0.0, cosine(self.vector, row["embedding"] or []))
            score = lexical + semantic
            if score > 0:
                properties = {key: value for key, value in row.items() if key not in ("content", "embedding")}
                properties["fingerprint"] = evidence_fingerprint(
                    row["project_id"], row["evidence_id"], row["title"], text, row["trust"], row["sources"],
                )
                ranked.append(NodeWithScore(
                    node=TextNode(id_=row["evidence_id"], text=text[:3500], metadata=properties),
                    score=score,
                ))
        ranked.sort(key=lambda item: (-item.score, item.node.node_id))
        if self.diverse:
            first = {}
            later = []
            for item in ranked:
                project = item.node.metadata["project_id"]
                if project in first:
                    later.append(item)
                else:
                    first[project] = item
            ranked = [*first.values(), *later]
        return ranked[:self.limit]


class LocalEmbedding:
    name = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"

    def __init__(self):
        from fastembed import TextEmbedding

        self.model = TextEmbedding(model_name=self.name, threads=2)
        self.lock = RLock()

    def encode(self, texts):
        with self.lock:
            return [vector.tolist() for vector in self.model.embed(texts, batch_size=8)]


class TenantStore:
    def __init__(self, path, embedder=None):
        self.db = lb.Database(str(path), buffer_pool_size=128 * 1024 * 1024, max_num_threads=2)
        self.graph = LadybugPropertyGraphStore(self.db, use_vector_index=False, sanitize_query_output=False)
        self.embedder = embedder
        self.lock = RLock()
        ddl = Path(__file__).with_name("schema.cypher").read_text(encoding="utf-8")
        for statement in ddl.split(";"):
            if statement.strip():
                self.query(statement)

    def query(self, cypher, **parameters):
        return self.graph.structured_query(cypher, parameters)

    def close(self):
        self.graph.async_connection.close()
        self.graph.connection.close()
        self.db.close()

    def sync(self, project_id, snapshot):
        fingerprint = digest(snapshot.model_dump_json(exclude={"revision"}))
        model = self.embedder.name if self.embedder else ""
        with self.lock:
            rows = self.query(
                "MATCH (p:ResearchProject {id: $pid}) RETURN p.revision AS revision, "
                "p.fingerprint AS fingerprint, p.embedding_model AS embedding_model",
                pid=project_id,
            )
            previous = rows[0] if rows else {"revision": -1, "fingerprint": "", "embedding_model": ""}
            if snapshot.revision < previous["revision"] or (
                snapshot.revision == previous["revision"] and fingerprint != previous["fingerprint"]
            ):
                raise RevisionConflict
            if fingerprint == previous["fingerprint"] and model == previous["embedding_model"]:
                if snapshot.revision > previous["revision"]:
                    self.query("MATCH (p:ResearchProject {id: $pid}) SET p.revision = $revision",
                               pid=project_id, revision=snapshot.revision)
                return False

            papers = {paper.id: paper for paper in snapshot.papers}
            entries = [
                (f"paper:{paper.id}", "paper", paper.title, f"{paper.findings}\n{paper.excerpt}", paper.trust, [paper.id], None, None)
                for paper in snapshot.papers
            ] + [
                (artifact.id, artifact.kind, artifact.title, artifact.text, artifact.trust, artifact.paper_ids, artifact.method, artifact.concept)
                for artifact in snapshot.artifacts
            ]
            texts = [f"{title}\n{text[:4000]}" for _, _, title, text, *_ in entries]
            vectors = self.embedder.encode(texts) if self.embedder and texts else [[] for _ in entries]
            self.query("BEGIN TRANSACTION")
            try:
                self.query(
                    "MERGE (p:ResearchProject {id: $pid}) SET p.title = $title, p.revision = $revision, "
                    "p.fingerprint = $fingerprint, p.embedding_model = $model",
                    pid=project_id, title=snapshot.title, revision=snapshot.revision, fingerprint=fingerprint, model=model,
                )
                self.query(
                    "MATCH (:ResearchProject {id: $pid})-[:HAS_EVIDENCE]->(e:ResearchEvidence) DETACH DELETE e",
                    pid=project_id,
                )
                for entry, vector in zip(entries, vectors, strict=True):
                    self.insert(project_id, entry, vector, papers)
                self.query("COMMIT")
            except Exception:
                self.query("ROLLBACK")
                raise
            return True

    def insert(self, project_id, entry, vector, papers):
        key, kind, title, text, trust, paper_ids, method, concept = entry
        evidence_id = f"{project_id}:{key}"
        self.query(
            "MATCH (p:ResearchProject {id: $pid}) CREATE "
            "(p)-[:HAS_EVIDENCE]->(:ResearchEvidence {id: $id, kind: $kind, title: $title, "
            "content: $text, trust: $trust, embedding: $vector})",
            pid=project_id, id=evidence_id, kind=kind, title=title, text=text, trust=trust, vector=vector,
        )
        for source in sorted({papers[paper_id].url for paper_id in paper_ids}):
            self.query(
                "MATCH (e:ResearchEvidence {id: $id}) MERGE (s:SourcePaper {id: $sid}) "
                "SET s.url = $url MERGE (e)-[:CITES_SOURCE]->(s)",
                id=evidence_id, sid=digest(source), url=source,
            )
        if kind == "paper":
            for entity in papers[paper_ids[0]].entities:
                self.query(
                    "MATCH (e:ResearchEvidence {id: $id}) MERGE (n:ResearchEntity {id: $eid}) "
                    "SET n.kind = $kind, n.name = $name MERGE (e)-[:MENTIONS_ENTITY {quote: $quote}]->(n)",
                    id=evidence_id, eid=digest(f"{entity.kind}:{entity.name.casefold()}"),
                    kind=entity.kind, name=entity.name, quote=entity.quote,
                )
        for label, edge, value in (
            ("ResearchMethod", "USES_METHOD", method), ("ResearchConcept", "MEASURES_CONCEPT", concept)
        ):
            if value:
                self.query(
                    f"MATCH (e:ResearchEvidence {{id: $id}}) MERGE (n:{label} {{id: $tid}}) "
                    f"SET n.name = $name MERGE (e)-[:{edge}]->(n)",
                    id=evidence_id, tid=digest(value.casefold()), name=value,
                )

    def search(self, request, project_id=None):
        with self.lock:
            rows = self.query(
                "MATCH (p:ResearchProject)-[:HAS_EVIDENCE]->(e:ResearchEvidence) WHERE p.id <> $exclude "
                "AND ($project = '' OR p.id = $project) "
                "OPTIONAL MATCH (e)-[:CITES_SOURCE]->(s:SourcePaper) "
                "OPTIONAL MATCH (e)-[:USES_METHOD]->(m:ResearchMethod) "
                "OPTIONAL MATCH (e)-[:MEASURES_CONCEPT]->(c:ResearchConcept) "
                "OPTIONAL MATCH (e)-[:MENTIONS_ENTITY]->(n:ResearchEntity) "
                "RETURN p.id AS project_id, p.title AS project_title, e.id AS evidence_id, "
                "e.title AS title, e.kind AS kind, e.content AS content, e.trust AS trust, "
                "CASE WHEN p.embedding_model = $model THEN e.embedding ELSE CAST([] AS DOUBLE[]) END AS embedding, "
                "m.name AS method, c.name AS concept, collect(DISTINCT s.url) AS sources, "
                "collect(DISTINCT n.name) AS entities",
                exclude=str(request.exclude_project or ""), project=str(project_id or ""),
                model=self.embedder.name if self.embedder else "",
            )
        vector = self.embedder.encode([request.query])[0] if self.embedder and rows else []
        return [
            {**item.node.metadata, "text": item.node.text, "score": item.score}
            for item in EvidenceRetriever(rows, request.limit, vector, request.diverse).retrieve(request.query)
        ]
