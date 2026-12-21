"""Serve the staged deployment state until a Google OAuth client is installed."""
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from uuid import uuid4

if os.environ.get("WORKSPACE_SETUP_PENDING") != "true":
    os.execv(sys.executable, [sys.executable, "/app/main.py", *sys.argv[1:]])

# Check the same write/rename/read operations FastMCP uses for its OAuth store.
directory = Path(os.environ["WORKSPACE_MCP_OAUTH_PROXY_DISK_DIRECTORY"])
probe = directory / f"startup-{uuid4().hex}"
renamed = probe.with_suffix(".ready")
try:
    probe.write_text("ok")
    probe.replace(renamed)
    if renamed.read_text() != "ok":
        raise RuntimeError("Cloud Storage OAuth volume failed its startup check.")
finally:
    probe.unlink(missing_ok=True)
    renamed.unlink(missing_ok=True)


class SetupPending(BaseHTTPRequestHandler):
    def do_GET(self):
        response = json.dumps({"status": "awaiting_google_oauth_client"}).encode()
        self.send_response(200 if self.path == "/health" else 503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(response)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(response)

    do_POST = do_GET

    def log_message(self, *_args):
        pass


HTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), SetupPending).serve_forever()
