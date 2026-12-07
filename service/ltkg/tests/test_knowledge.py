from pathlib import Path
import tempfile
import unittest
from uuid import uuid4

from fastapi.testclient import TestClient

from autosci_ltkg.server import create_app
from autosci_ltkg.store import digest


class FixtureEmbedding:
    name = "fixture"

    def encode(self, texts):
        return [[0.0, 1.0] if "unrelated" in text else [1.0, 0.0] for text in texts]


class KnowledgeTest(unittest.TestCase):
    def test_isolation_revisions_and_reopen(self):
        tokens = {"alpha": "a" * 43, "beta": "b" * 43}
        credentials = {tenant: digest(token) for tenant, token in tokens.items()}
        alpha = {"Authorization": f'Bearer {tokens["alpha"]}'}
        beta = {"Authorization": f'Bearer {tokens["beta"]}'}
        pid = str(uuid4())
        path = f"/v1/projects/{pid}"
        query = {"query": "ranking"}
        record = {
            "title": "One project", "revision": 2,
            "papers": [{
                "id": "p", "title": "Ranking", "url": "https://example.org/paper",
                "excerpt": "paper excerpt BM25", "findings": "study results", "trust": "Pass",
                "entities": [{"kind": "method", "name": "BM25", "quote": "BM25"}],
            }],
            "artifacts": [{
                "id": "experiment", "kind": "experiment", "title": "Ranking test",
                "text": "Compared two methods", "trust": "Warn", "paper_ids": ["p"], "method": "BM25", "concept": "recall",
            }],
        }
        with tempfile.TemporaryDirectory() as data:
            root = Path(data)
            with TestClient(create_app(root, credentials, FixtureEmbedding())) as client:
                self.assertEqual(client.post("/v1/search", json=query).status_code, 401)
                first = client.put(path, json=record, headers=alpha)
                self.assertEqual(first.json(), {"changed": True})
                self.assertEqual(client.put(path, json=record, headers=alpha).json(), {"changed": False})
                self.assertEqual(
                    client.post("/v1/search", json=query, headers={**beta, "X-Tenant-Id": "alpha"}).json(),
                    {"evidence": []},
                )
                beta_record = {"title": "Beta private", "revision": 1, "papers": [], "artifacts": []}
                self.assertEqual(client.put(path, json=beta_record, headers=beta).status_code, 200)
                response = client.post("/v1/search", json={"query": "semantic-only"}, headers=alpha)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(len(response.json()["evidence"]), 2)
                self.assertEqual(response.json()["evidence"][0]["sources"], ["https://example.org/paper"])
                self.assertEqual(response.json()["evidence"][0]["project_id"], pid)
                self.assertEqual(
                    client.post("/v1/search", json={**query, "exclude_project": pid}, headers=alpha).json(),
                    {"evidence": []},
                )
            with TestClient(create_app(root, credentials, FixtureEmbedding())) as reopened:
                self.assertEqual(len(reopened.post("/v1/search", json=query, headers=alpha).json()["evidence"]), 2)
                newer = {**record, "revision": 3, "artifacts": []}
                self.assertEqual(reopened.put(path, json=newer, headers=alpha).status_code, 200)
                self.assertEqual(reopened.put(path, json=record, headers=alpha).status_code, 409)
                self.assertEqual(len(reopened.post("/v1/search", json=query, headers=alpha).json()["evidence"]), 1)
                self.assertEqual(len(list(root.glob("*.lbug"))), 2)


if __name__ == "__main__":
    unittest.main()
