"""Runs the measurement when it starts and tells how it stands: GET /status on port 8080."""
import json
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

state = {"state": "running"}


def measure():
    global state
    r = subprocess.run([sys.executable, "measure.py", "/models", "/tmp/clips", "90"], capture_output=True, text=True)
    try:
        state = {"state": "done", "result": json.loads(r.stdout.strip().splitlines()[-1])} if r.returncode == 0 else {"state": "failed", "error": r.stderr[-300:]}
    except (ValueError, IndexError):
        state = {"state": "failed", "error": "no result"}


class Status(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps(state).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    threading.Thread(target=measure, daemon=True).start()
    ThreadingHTTPServer(("0.0.0.0", 8080), Status).serve_forever()
