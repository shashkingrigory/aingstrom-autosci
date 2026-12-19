import json
import os
import socket
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, HTTPServer
from benchmark import run


@lru_cache(maxsize=1)
def benchmark():
    return run()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            data = {"ok": True}
        elif self.path == "/bm25-rrf":
            data = benchmark()
        else:
            self.send_error(404)
            return
        body = json.dumps(data, allow_nan=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class PrivateServer(HTTPServer):
    address_family = socket.AF_INET6


with PrivateServer(("::", int(os.getenv("PORT", "8080"))), Handler) as server:
    server.serve_forever()
