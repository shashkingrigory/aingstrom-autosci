from contextlib import asynccontextmanager
from hmac import compare_digest
from pathlib import Path
from threading import Lock
from typing import Annotated
from uuid import UUID
import re

from fastapi import Depends, FastAPI, Header, HTTPException

from .models import Search, Snapshot
from .store import RevisionConflict, TenantStore, digest

TENANT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")
TOKEN = re.compile(r"Bearer ([A-Za-z0-9_-]{43})")


def create_app(data_dir: Path, credentials: dict[str, str], embedder=None):
    if not credentials or any(
        not TENANT.fullmatch(tenant) or not re.fullmatch(r"[0-9a-f]{64}", token_hash)
        for tenant, token_hash in credentials.items()
    ) or len(set(credentials.values())) != len(credentials):
        raise ValueError("Invalid tenant credential map")
    data_dir.mkdir(parents=True, exist_ok=True)
    guard = Lock()
    stores = {}

    @asynccontextmanager
    async def lifespan(_app):
        try:
            yield
        finally:
            for store in stores.values():
                store.close()

    app = FastAPI(title="AutoSci Long-Term Knowledge", lifespan=lifespan)

    def tenant_store(authorization: Annotated[str | None, Header()] = None) -> TenantStore:
        match = TOKEN.fullmatch(authorization or "")
        candidate = digest(match[1]) if match else ""
        tenant = None
        for name, token_hash in credentials.items():
            if compare_digest(candidate, token_hash):
                tenant = name
        if tenant is None:
            raise HTTPException(status_code=401, detail="Invalid service credential")
        with guard:
            if tenant not in stores:
                stores[tenant] = TenantStore(data_dir / f"{digest(tenant)}.lbug", embedder)
            return stores[tenant]

    @app.put("/v1/projects/{project_id}")
    def sync(project_id: UUID, snapshot: Snapshot, store: Annotated[TenantStore, Depends(tenant_store)]):
        try:
            return {"changed": store.sync(str(project_id), snapshot)}
        except RevisionConflict as exc:
            raise HTTPException(status_code=409, detail="Stale or conflicting project revision") from exc

    @app.post("/v1/search")
    def search(request: Search, store: Annotated[TenantStore, Depends(tenant_store)]):
        return {"evidence": store.search(request)}

    return app
