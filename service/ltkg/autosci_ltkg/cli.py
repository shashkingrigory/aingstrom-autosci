import argparse
import json
import os
from pathlib import Path
import secrets
from uuid import uuid4

import uvicorn

from .server import TENANT, create_app
from .store import LocalEmbedding, digest


def read_credentials(path):
    return json.loads(path.read_text(encoding="utf-8"))


def create_private(path, text):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
        file.write(text + "\n")


def add_tenant(args):
    if not TENANT.fullmatch(args.tenant):
        raise ValueError("Invalid tenant identifier")
    credentials = read_credentials(args.credentials) if args.credentials.exists() else {}
    if args.tenant in credentials:
        raise ValueError("Tenant already exists")
    for path in (args.credentials, args.token_file):
        path.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    credentials[args.tenant] = digest(token)
    temporary = args.credentials.with_name(f".{args.credentials.name}.{uuid4().hex}.tmp")
    create_private(args.token_file, token)
    try:
        create_private(temporary, json.dumps(credentials, indent=2))
        temporary.replace(args.credentials)
    except Exception:
        args.token_file.unlink()
        raise
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(prog="autosci-ltkg")
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("add-tenant")
    create.add_argument("--tenant", required=True)
    create.add_argument("--credentials", type=Path, required=True)
    create.add_argument("--token-file", type=Path, required=True)
    serve = commands.add_parser("serve")
    serve.add_argument("--credentials", type=Path, required=True)
    serve.add_argument("--data-dir", type=Path, required=True)
    serve.add_argument("--port", type=int, default=8765)
    serve.add_argument("--embeddings", action="store_true")
    args = parser.parse_args()
    if args.command == "add-tenant":
        add_tenant(args)
        return
    app = create_app(args.data_dir, read_credentials(args.credentials), LocalEmbedding() if args.embeddings else None)
    uvicorn.run(app, host="127.0.0.1", port=args.port, workers=1, access_log=False)


if __name__ == "__main__":
    main()
