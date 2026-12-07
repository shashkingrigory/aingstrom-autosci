import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID, uuid4

from pydantic import Field, StringConstraints, model_validator

from .models import Request
from .store import digest, evidence_fingerprint

Stage = Literal["literature", "ideation", "experiment", "writing", "rebuttal"]
DagStage = Literal["ideation", "experiment", "rebuttal"]
Text = Annotated[str, StringConstraints(min_length=1, max_length=2400, strip_whitespace=True)]
VersionId = Annotated[str, StringConstraints(pattern=r"^(base|[0-9a-f]{32})$")]
NodeId = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9-]{0,63}$")]
EvidenceId = Annotated[str, StringConstraints(min_length=1, max_length=130)]
EMPTY = {"protocols": {}, "dags": {}, "dreams": []}
DAG_IDS = {"ideation": "ideation-debate", "experiment": "experiment-variations", "rebuttal": "rebuttal-ensemble"}
COUNTERS = ("accepted", "warnings", "blocked", "form", "content", "execution", "revisions", "dag_failed", "dag_completed")


class EvolutionError(Exception):
    def __init__(self, status, message):
        self.status, self.message = status, message


class Node(Request):
    id: NodeId
    op: Literal["gene", "deba", "vari", "ens"]
    dependencies: list[NodeId] = Field(alias="from", min_length=1, max_length=8)
    count: int | None = Field(default=None, ge=1, le=4)
    angles: list[Text] | None = Field(default=None, min_length=1, max_length=4)

    @model_validator(mode="after")
    def arguments(self):
        if (self.op in ("gene", "deba")) != (self.count is not None) or (self.op == "vari") != (self.angles is not None):
            raise ValueError("Operator parameters do not match its type")
        if self.id == "context" or len(set(self.dependencies)) != len(self.dependencies):
            raise ValueError("Invalid DAG node identity or dependencies")
        return self


class Template(Request):
    id: NodeId
    stage: DagStage
    version: int = Field(ge=1, le=1000000)
    output: NodeId
    nodes: list[Node] = Field(min_length=1, max_length=8)

    @model_validator(mode="after")
    def graph(self):
        nodes = {node.id: node for node in self.nodes}
        if len(nodes) != len(self.nodes) or self.id != DAG_IDS[self.stage] or self.output == "context":
            raise ValueError("Invalid template identity")
        if sum(node.count or len(node.angles or []) or 1 for node in self.nodes) > 16:
            raise ValueError("Template exceeds the child invocation budget")
        done, open_nodes = {"context"}, set()

        def walk(node_id):
            if node_id in done:
                return
            if node_id not in nodes or node_id in open_nodes:
                raise ValueError("DAG cycle or unknown dependency")
            open_nodes.add(node_id)
            for dependency in nodes[node_id].dependencies:
                walk(dependency)
            open_nodes.remove(node_id)
            done.add(node_id)

        walk(self.output)
        if len(done) != len(nodes) + 1:
            raise ValueError("Disconnected DAG nodes")
        return self


class Insight(Request):
    kind: Literal["association", "hypothesis"]
    text: Text
    evidence_ids: list[EvidenceId] = Field(min_length=2, max_length=6)
    evidence_hashes: dict[EvidenceId, Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]]


class Proposal(Request):
    skill: Literal["dream", "forge", "morph"]
    base: VersionId
    summary: Text
    verdict: Literal["Pass", "Warn"]
    findings: list[Text] = Field(max_length=12)
    stage: Stage | None = None
    protocol: Text | None = None
    template: Template | None = None
    insights: list[Insight] | None = Field(default=None, min_length=1, max_length=4)

    @model_validator(mode="after")
    def changes(self):
        populated = {field for field in ("stage", "protocol", "template", "insights") if getattr(self, field) is not None}
        expected = {"dream": {"insights"}, "forge": {"stage", "protocol"}, "morph": {"template"}}[self.skill]
        if populated != expected or (self.verdict == "Warn" and not self.findings):
            raise ValueError("Invalid evolutionary changes or guard result")
        return self


class RunReport(Request):
    id: UUID
    version: VersionId
    scope: Literal["literature", "ideation", "experiment", "writing", "rebuttal"]
    model: Annotated[str, StringConstraints(min_length=1, max_length=250)]
    bundle: Annotated[str, StringConstraints(pattern=r"^\d+\.\d+\.\d+$")]
    dag: bool
    counters: dict[str, Annotated[int, Field(ge=0, le=1000)]]

    @model_validator(mode="after")
    def known_counters(self):
        if set(self.counters) != set(COUNTERS) or self.counters["warnings"] > self.counters["accepted"]:
            raise ValueError("Invalid report counters")
        return self


def dumps(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def check_credentials(value):
    if re.search(r"sk-or-v1-[\da-z_-]{16,}|Bearer\s+[\da-z_.-]{20,}", dumps(value), re.IGNORECASE):
        raise EvolutionError(422, "Credentials cannot enter SciEvolve")


class Evolution:
    def __init__(self, store):
        self.store = store
        self.query = store.query
        with store.lock:
            ddl = Path(__file__).with_name("evolve.cypher").read_text(encoding="utf-8")
            for statement in ddl.split(";"):
                if statement.strip():
                    self.query(statement)

    def head(self):
        rows = self.query("MATCH (h:EvolveHead {id: 'active'}) RETURN h.version AS version")
        return rows[0]["version"] if rows else "base"

    def version(self, version):
        if version == "base":
            return {"parent": None, "genome": dumps(EMPTY), "digest": digest(dumps(EMPTY))}
        rows = self.query("MATCH (v:EvolveVersion {id: $id}) RETURN v.parent AS parent, v.genome AS genome, "
                          "v.digest AS digest", id=version)
        if not rows:
            raise EvolutionError(404, "Unknown genome version")
        return rows[0]

    def sources(self, evidence_ids):
        rows = self.query(
            "MATCH (p:ResearchProject)-[:HAS_EVIDENCE]->(e:ResearchEvidence) WHERE e.id IN $ids "
            "OPTIONAL MATCH (e)-[:CITES_SOURCE]->(s:SourcePaper) "
            "RETURN e.id AS id, e.title AS title, e.content AS content, e.trust AS trust, p.id AS project, "
            "collect(DISTINCT s.url) AS urls", ids=evidence_ids,
        )
        return {
            row["id"]: {
                "project": row["project"], "fingerprint": evidence_fingerprint(
                    row["project"], row["id"], row["title"], row["content"], row["trust"], row["urls"],
                ),
            }
            for row in rows if any(row["urls"])
        }

    def active(self):
        with self.store.lock:
            head = self.head()
            record = self.version(head)
            config = json.loads(record["genome"])
            ids = list({eid for insight in config["dreams"] for eid in insight["sources"]})
            current = self.sources(ids) if ids else {}
            config["dreams"] = [
                insight for insight in config["dreams"]
                if all(current.get(eid) == source for eid, source in insight["sources"].items())
            ]
            return {"version": head, "parent": record["parent"], "digest": record["digest"], **config}

    def draft(self, proposal):
        data = proposal.model_dump(mode="json", by_alias=True, exclude_none=True)
        check_credentials(data)
        with self.store.lock:
            if proposal.base != self.head():
                raise EvolutionError(409, "Active version changed. Generate the draft again.")
            if proposal.skill == "dream":
                for insight in data["insights"]:
                    ids = sorted(set(insight.pop("evidence_ids")))
                    sources = self.sources(ids)
                    if set(sources) != set(ids) or len({source["project"] for source in sources.values()}) < 2:
                        raise EvolutionError(422, "Dream insights require current cited evidence from two projects")
                    if insight.pop("evidence_hashes") != {eid: source["fingerprint"] for eid, source in sources.items()}:
                        raise EvolutionError(409, "Dream evidence changed during review")
                    insight["sources"] = sources
            review = {"verdict": data.pop("verdict"), "findings": data.pop("findings")}
            draft_id = uuid4().hex
            self.query(
                "CREATE (:EvolveDraft {id: $id, base: $base, skill: $skill, proposal: $proposal, review: $review, created: $created})",
                id=draft_id, base=proposal.base, skill=proposal.skill, proposal=dumps(data), review=dumps(review), created=timestamp(),
            )
            return self.inspect(draft_id)

    def inspect(self, draft_id):
        with self.store.lock:
            rows = self.query("MATCH (d:EvolveDraft {id: $id}) RETURN d.base AS base, d.skill AS skill, "
                              "d.proposal AS proposal, d.review AS review", id=draft_id)
            if not rows:
                raise EvolutionError(404, "Unknown draft")
            row = rows[0]
            return {"id": draft_id, "base": row["base"], "skill": row["skill"],
                    "proposal": json.loads(row["proposal"]), "review": json.loads(row["review"])}

    def audit(self, action, old, new):
        self.query("CREATE (:EvolveAudit {id: $id, action: $action, old_version: $old, new_version: $new, created: $time})",
                   id=uuid4().hex, action=action, old=old, new=new, time=timestamp())
        self.query("MERGE (h:EvolveHead {id: 'active'}) SET h.version = $new", new=new)

    def apply(self, draft_id):
        with self.store.lock:
            draft = self.inspect(draft_id)
            base = self.head()
            if draft["base"] != base:
                raise EvolutionError(409, "Draft base differs from the active version")
            data = draft["proposal"]
            genome = json.loads(self.version(base)["genome"])
            if draft["skill"] == "forge":
                genome["protocols"][data["stage"]] = data["protocol"]
            elif draft["skill"] == "morph":
                template = data["template"]
                old = genome["dags"].get(template["stage"])
                template["version"] = (old["version"] if old else 1) + 1
                genome["dags"][template["stage"]] = template
            else:
                for insight in data["insights"]:
                    if self.sources(list(insight["sources"])) != insight["sources"]:
                        raise EvolutionError(409, "Dream evidence changed. Generate a new draft.")
                genome["dreams"] = (genome["dreams"] + data["insights"])[-12:]

            if self.query("MATCH (v:EvolveVersion {id: $id}) RETURN v.id AS id", id=draft_id):
                raise EvolutionError(409, "Draft already activated once")
            encoded = dumps(genome)
            self.query("BEGIN TRANSACTION")
            try:
                self.query(
                    "CREATE (:EvolveVersion {id: $id, parent: $base, genome: $data, digest: $hash, created: $time})",
                    id=draft_id, base=base, data=encoded, hash=digest(encoded), time=timestamp(),
                )
                if draft["skill"] == "dream":
                    for index, insight in enumerate(data["insights"]):
                        iid = f"{draft_id}:{index}"
                        self.query("CREATE (:DreamInsight {id: $id, version: $version, kind: $kind, text: $text})",
                                   id=iid, version=draft_id, kind=insight["kind"], text=insight["text"])
                        for eid, source in insight["sources"].items():
                            self.query("MATCH (i:DreamInsight {id: $id}), (e:ResearchEvidence {id: $eid}) "
                                       "CREATE (i)-[:SUPPORTED_BY {fingerprint: $fingerprint}]->(e)",
                                       id=iid, eid=eid, fingerprint=source["fingerprint"])
                self.audit("apply", base, draft_id)
                self.query("COMMIT")
            except Exception:
                self.query("ROLLBACK")
                raise
            return self.active()

    def rollback(self):
        with self.store.lock:
            base = self.head()
            parent = self.version(base)["parent"]
            if parent is None:
                raise EvolutionError(409, "Already using the bundled genome")
            self.query("BEGIN TRANSACTION")
            try:
                self.audit("rollback", base, parent)
                self.query("COMMIT")
            except Exception:
                self.query("ROLLBACK")
                raise
            return self.active()

    def record(self, report):
        with self.store.lock:
            self.version(report.version)
            self.query("MERGE (r:EvolveRun {id: $id}) ON CREATE SET r.version = $version, "
                       "r.scope = $scope, r.model = $model, r.bundle = $bundle, r.dag = $dag, r.counters = $counters",
                       id=str(report.id), version=report.version, scope=report.scope, model=report.model,
                       bundle=report.bundle, dag=report.dag, counters=dumps(report.counters))
            return {"recorded": True}

    def history(self):
        with self.store.lock:
            entries = self.query("MATCH (a:EvolveAudit) RETURN a.action AS action, a.old_version AS from_version, "
                                 "a.new_version AS to_version, a.created AS time ORDER BY a.created DESC LIMIT 30")
            return {"version": self.head(), "activity": entries}

    def monitor(self):
        with self.store.lock:
            head = self.head()
            parent = self.version(head)["parent"]
            if parent is None:
                return {"version": head, "parent": parent, "cohorts": []}
            rows = self.query("MATCH (r:EvolveRun) WHERE r.version IN $versions RETURN r.version AS version, "
                              "r.scope AS scope, r.model AS model, r.bundle AS bundle, r.dag AS dag, r.counters AS counters",
                              versions=[head, parent])
        groups = {}
        for row in rows:
            key = (row["scope"], row["model"], row["bundle"], row["dag"])
            group = groups.setdefault(key, {head: [], parent: []})
            group[row["version"]].append(json.loads(row["counters"]))
        cohorts = []
        for (scope, model, bundle, dag), group in sorted(groups.items()):
            before, after = group[parent], group[head]
            def rates(values):
                sums = {key: sum(item[key] for item in values) for key in COUNTERS}
                attempts = sum(sums[key] for key in ("accepted", "blocked", "form", "content", "execution"))
                rate = sums["accepted"] / attempts if attempts else None
                return {"samples": len(values), "acceptance": rate, **sums}

            first, second = rates(before), rates(after)
            comparable = min(len(before), len(after)) >= 5 and first["acceptance"] is not None and second["acceptance"] is not None
            recommend = comparable and first["acceptance"] - second["acceptance"] > 0.10
            cohorts.append({"stage": scope, "model": model, "bundle": bundle, "dag": dag, "before": first, "after": second,
                            "comparable": comparable, "recommend_rollback": recommend})
        return {"version": head, "parent": parent, "cohorts": cohorts}
