from pathlib import Path
import tempfile
import unittest
from uuid import uuid4

from fastapi.testclient import TestClient

from autosci_ltkg.evolve import COUNTERS
from autosci_ltkg.server import create_app
from autosci_ltkg.store import digest


class EvolutionTest(unittest.TestCase):
    def test_reviewed_versions_metrics_and_isolation(self):
        credentials = {"alpha": digest("a" * 43), "beta": digest("b" * 43)}
        alpha = {"Authorization": "Bearer " + "a" * 43}
        beta = {"Authorization": "Bearer " + "b" * 43}
        root = "/v1/evolve"
        with tempfile.TemporaryDirectory() as temporary:
            data = Path(temporary)
            with TestClient(create_app(data, credentials)) as client:
                def get(path, headers=alpha):
                    return client.get(root + path, headers=headers)

                def post(path, body=None, headers=alpha):
                    return client.post(root + path, json=body, headers=headers)

                ids = [str(uuid4()), str(uuid4())]
                paper = {"id": "p", "title": "ranking", "url": "https://example.org/p", "excerpt": "e",
                         "findings": "Ranking improves recall.", "trust": "Pass"}
                for pid in ids:
                    response = client.put(f"/v1/projects/{pid}", headers=alpha, json={
                        "title": "Ranking project", "revision": 1, "papers": [paper], "artifacts": [],
                    })
                    self.assertEqual(response.status_code, 200)
                evidence = client.post("/v1/search", headers=alpha, json={"query": "ranking", "diverse": True}).json()["evidence"]
                common = {"base": "base", "summary": "Compare ranking protocols", "verdict": "Pass", "findings": []}
                dream = {**common, "skill": "dream", "insights": [{
                    "kind": "hypothesis", "text": "Test the method on a larger corpus.",
                    "evidence_ids": [item["evidence_id"] for item in evidence],
                    "evidence_hashes": {item["evidence_id"]: item["fingerprint"] for item in evidence},
                }]}
                created = post("/drafts", dream)
                self.assertEqual(created.status_code, 200, created.text)
                did = created.json()["id"]
                self.assertEqual(get("/active").json()["version"], "base")
                self.assertEqual(get(f"/drafts/{did}", beta).status_code, 404)
                self.assertEqual(post(f"/drafts/{did}/apply", headers=beta).status_code, 404)
                applied = post(f"/drafts/{did}/apply")
                self.assertEqual(applied.status_code, 200, applied.text)
                self.assertEqual(len(applied.json()["dreams"]), 1)
                self.assertEqual(get("/active", beta).json()["version"], "base")

                forge = {**common, "base": did, "skill": "forge", "stage": "writing", "protocol": "Check baselines."}
                fid = post("/drafts", forge).json()["id"]
                other = post("/drafts", forge).json()["id"]
                self.assertEqual(post(f"/drafts/{fid}/apply").json()["protocols"]["writing"], "Check baselines.")
                self.assertEqual(post(f"/drafts/{other}/apply").status_code, 409)
                self.assertEqual(post("/drafts", {**forge, "base": fid, "verdict": "Block"}).status_code, 422)

                template = {"id": "ideation-debate", "stage": "ideation", "version": 1,
                            "output": "gene", "nodes": [{"id": "gene", "op": "gene", "from": ["context"], "count": 1}]}
                morph = {**common, "base": fid, "skill": "morph", "template": template}
                malformed = {**morph, "template": {**template, "nodes": [
                    {"id": "gene", "op": "gene", "count": 1, "from": ["gene"]},
                ]}}
                self.assertEqual(post("/drafts", malformed).status_code, 422)
                mid = post("/drafts", morph).json()["id"]
                self.assertEqual(post(f"/drafts/{mid}/apply").json()["dags"]["ideation"]["version"], 2)

                for version, counter in ((fid, "accepted"), (mid, "blocked")):
                    for _ in range(5):
                        counters = dict.fromkeys(COUNTERS, 0) | {counter: 1}
                        report = {"id": str(uuid4()), "version": version, "scope": "writing",
                                  "model": "fixture", "bundle": "0.3.0", "dag": False, "counters": counters}
                        self.assertEqual(post("/runs", report).status_code, 200)
                        self.assertEqual(post("/runs", report).status_code, 200)
                metrics = get("/monitor").json()["cohorts"][0]
                self.assertEqual(metrics["after"]["samples"], 5)
                self.assertTrue(metrics["recommend_rollback"])
                self.assertEqual(get("/active").json()["version"], mid)
                self.assertEqual(post("/rollback").json()["version"], fid)
                self.assertEqual(get("/history").json()["activity"][0]["action"], "rollback")

                for pid in ids:
                    response = client.put(f"/v1/projects/{pid}", headers=alpha, json={
                        "title": "Ranking project", "revision": 2, "papers": [], "artifacts": [],
                    })
                    self.assertEqual(response.status_code, 200)
                self.assertEqual(get("/active").json()["dreams"], [])

            with TestClient(create_app(data, credentials)) as reopened:
                active = reopened.get(root + "/active", headers=alpha).json()
                self.assertEqual(active["version"], fid)
                self.assertEqual(active["protocols"]["writing"], "Check baselines.")
                self.assertEqual(active["dags"], {})


if __name__ == "__main__":
    unittest.main()
