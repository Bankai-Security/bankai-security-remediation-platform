"""Minimal app for live verifier runs: reports its build revision and optional readiness and smoke endpoints."""
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

ROUTES = {"/version": os.environ["APP_SHA"].encode(), "/": b"home"}
if os.environ.get("NO_READY") != "1":
    ROUTES.update({"/ready": b"ready", "/smoke": b"ok"})


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = ROUTES.get(self.path)
        self.send_response(200 if body is not None else 404)
        self.end_headers()
        self.wfile.write(body or b"")


HTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
