"""
Port 8080. Started with WORK=pictures it checks uploaded pictures: POST /picture with the file, and the answer is 200 with
the blurred copy and its type in `X-Ext`, 204 where there is no woman, or 422 for a file it can't read. With
WORK=measure it runs the measurement, and with anything else it does nothing. GET /status tells how it stands.
"""
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BYTES = 30 * 1024 * 1024
state = {"state": "running"}
one_at_a_time = threading.Lock()
models = None


def measure():
    global state
    r = subprocess.run([sys.executable, "measure.py", "/models", "/tmp/clips", "90"], capture_output=True, text=True)
    try:
        state = {"state": "done", "result": json.loads(r.stdout.strip().splitlines()[-1])} if r.returncode == 0 else {"state": "failed", "error": r.stderr[-300:]}
    except (ValueError, IndexError):
        state = {"state": "failed", "error": "no result"}


class Server(BaseHTTPRequestHandler):
    def answer(self, status, body=b"", **headers):
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.answer(200, json.dumps(state).encode(), content_type="application/json")

    def do_POST(self):
        size = int(self.headers.get("content-length") or 0)
        if self.path != "/picture" or models is None or not 0 < size <= MAX_BYTES:
            return self.answer(400)
        from picture import Unreadable, check_picture

        data = self.rfile.read(size)
        try:
            with one_at_a_time:
                copy = check_picture(data, models)
        except Unreadable as e:
            return self.answer(422, str(e).encode())
        if copy is None:
            return self.answer(204)
        self.answer(200, copy[0], x_ext=copy[1], content_type="application/octet-stream")

    def log_message(self, *_):
        pass


if __name__ == "__main__":
    work = os.environ.get("WORK")
    if work == "pictures":
        from check import Models

        models = Models("/models")
        state = {"state": "ready"}
    elif work == "measure":
        threading.Thread(target=measure, daemon=True).start()
    else:
        state = {"state": "failed", "error": "no work was named"}
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), Server).serve_forever()
