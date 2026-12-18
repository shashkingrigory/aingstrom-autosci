import json
import logging
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread

from deepseek_harness import DeepSeekHarness

MODEL = os.getenv("OPENROUTER_MODEL", "deepseek/deepseek-v4.1-flash")
PATCH = Path(__file__).with_name("openrouter.patch.yml").resolve()
smoke = {"status": "pending"}


def verify_literature():
    if not os.getenv("OPENROUTER_API_KEY"):
        smoke.update(status="missing_openrouter_key")
        print("Literature smoke test waiting for OPENROUTER_API_KEY")
        return
    try:
        smoke.update(status="running")
        print(f"Starting AutoSci literature check via OpenRouter ({MODEL})")
        with TemporaryDirectory(prefix="aingstrom-") as workspace:
            with DeepSeekHarness(
                dsh_home=os.environ["DSH_HOME"],
                cwd=workspace,
                provider="openrouter",
                model=MODEL,
                patches=(str(PATCH),),
                request_timeout_seconds=600,
            ) as harness:
                session = harness.start_session()
                session.set_working_directory(workspace)
                result = session.run("Call autosci_staging_literature exactly once, then stop.")
                print(f"DSH turn finished: {result.finish_reason}")
            state = json.loads((Path(workspace) / ".autosci/vault/active_memory.json").read_text(encoding="utf-8"))
            reviews = state.get("literatureReviews", [])
            if not reviews:
                failures = [event for event in state["events"] if event["type"] == "failure"]
                print(json.dumps({"check": "autosci_literature", "failures": failures,
                                  "review_findings": [item["findings"] for item in state["quarantine"]]}))
                raise RuntimeError("SciMem contains no accepted literature review")
            review = reviews[-1]
            verdict = review["guard"]["verdict"]
            sources = [paper["url"] for paper in review["artifact"]["papers"]]
            if verdict not in {"Pass", "Warn"} or len(sources) < 3 or not all(url.startswith("https://") for url in sources):
                raise ValueError("Invalid reviewed literature result")
        smoke.update(status="passed", verdict=verdict, sources=sources)
        print(json.dumps({"check": "autosci_literature", "provider": "openrouter", "model": MODEL, **smoke}))
    except Exception as error:
        smoke.update(status="failed", error=type(error).__name__)
        print(f"Literature smoke test failed: {type(error).__name__}")


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path not in {"/healthz", "/smoke"}:
            self.send_error(404)
            return
        payload = {"status": "ok"} if self.path == "/healthz" else smoke.copy()
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    runtime_log = logging.getLogger("deepseek_harness.runtime")
    handler = logging.StreamHandler()
    handler.addFilter(lambda record: "stderr: AutoSci " in record.getMessage())
    runtime_log.addHandler(handler)
    runtime_log.setLevel(logging.INFO)
    with ThreadingHTTPServer(("0.0.0.0", int(os.getenv("PORT", "8080"))), Handler) as server:
        Thread(target=verify_literature, daemon=True).start()
        server.serve_forever()

