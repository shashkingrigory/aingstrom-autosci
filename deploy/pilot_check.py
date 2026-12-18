import base64
import json
import os
from time import sleep
from urllib.request import Request, urlopen

CHECK_TITLE = "Staging verification · BM25/RRF"
CHECK_CHAT = "Persistence check"
QUESTION = "Find three scholarly sources with DOI on BM25 and Reciprocal Rank Fusion. Summarize what they measure."
HOST = "http://127.0.0.1:" + os.getenv("PORT", "8080")
AUTH = "Basic " + base64.b64encode(("pilot:" + os.environ["AINGSTROM_STAGING_PASSWORD"]).encode()).decode()


def api(path, body=None):
    data = None if body is None else json.dumps(body).encode()
    with urlopen(Request(HOST + path, data=data, headers={
        "Authorization": AUTH, "Content-Type": "application/json",
    }), timeout=8) as response:
        return json.load(response)


def verify():
    try:
        catalog = api("/api/workspace")
        project = next((p for p in catalog["projects"] if p["title"] == CHECK_TITLE), None)
        if project is None:
            project = api("/api/projects", {"title": CHECK_TITLE})
        chat = next((c for c in catalog["chats"] if c["project_id"] == project["id"] and c["title"] == CHECK_CHAT), None)
        if chat is None:
            chat = api("/api/chats", {"project_id": project["id"], "title": CHECK_CHAT})
        path = "/api/chats/" + chat["id"] + "/runs"
        existing = api(path)["runs"]
        if existing and existing[-1]["status"] == "completed":
            run = existing[-1]
            print(json.dumps({"check": "pilot", "event": "restored_after_restart", "id": run["id"],
                              "status": run["status"], "sources": [p["url"] for p in run["review"]["artifact"]["papers"]]}), flush=True)
            return
        if not existing:
            api("/api/runs", {"chat_id": chat["id"], "question": QUESTION})
        for _ in range(150):
            records = api(path)["runs"]
            if records and records[-1]["status"] in {"completed", "failed"}:
                run = records[-1]
                review = run["review"]
                print(json.dumps({"check": "pilot", "event": "completed_test", "id": run["id"], "status": run["status"],
                                  "error": run["error"], "verdict": review["guard"]["verdict"] if review else None,
                                  "sources": [p["url"] for p in review["artifact"]["papers"]] if review else []}), flush=True)
                return
            sleep(4)
        print("Pilot check exceeded its wait window", flush=True)
    except Exception as error:
        print(f"Pilot check failed: {type(error).__name__}", flush=True)
