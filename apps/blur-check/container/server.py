"""
Port 8080. Started with WORK=pictures it checks uploaded pictures: POST /picture with the file, and the answer is 200 with
the blurred copy and its type in `X-Ext`, 204 where there is no woman, or 422 for a file it can't read. With WORK=video it
checks one video: POST /video?seconds=&limit= with the file (202), then GET /status until it says `women`, `none`, `long` or `failed`, and
GET /places for where the women are. With WORK=measure it runs the measurement, and with anything else it does nothing.
"""
import json
import os
import subprocess
import sys
import threading
from urllib.parse import parse_qs, urlsplit
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MAX_BYTES = 30 * 1024 * 1024
state = {"state": "running"}
one_at_a_time = threading.Lock()
models = None
found = None


def measure():
    global state
    r = subprocess.run([sys.executable, "measure.py", "/models", "/tmp/clips", "90"], capture_output=True, text=True)
    try:
        state = {"state": "done", "result": json.loads(r.stdout.strip().splitlines()[-1])} if r.returncode == 0 else {"state": "failed", "error": r.stderr[-300:]}
    except (ValueError, IndexError):
        state = {"state": "failed", "error": "no result"}


def look(path, seconds, limit):
    global state, found
    from video import TooLong, check_video

    try:
        found = check_video(path, seconds, limit, models)
        state = {"state": "women" if found else "none"}
    except TooLong:
        state = {"state": "long"}
    except Exception as e:  # whatever it is, it is told
        state = {"state": "failed", "error": f"{type(e).__name__}: {e}"[:300]}


class Server(BaseHTTPRequestHandler):
    def answer(self, status, body=b"", **headers):
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name.replace("_", "-"), value)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def pieces(self):
        """The body, whether its length was told or not."""
        if "chunked" in (self.headers.get("transfer-encoding") or "").lower():
            while size := int(self.rfile.readline().split(b";")[0], 16):
                while size:
                    data = self.rfile.read(min(size, 1 << 20))
                    if not data:
                        raise ConnectionError("the file broke off")
                    size -= len(data)
                    yield data
                self.rfile.readline()
            while self.rfile.readline().strip():
                pass
            return
        size = int(self.headers.get("content-length") or 0)
        while size:
            data = self.rfile.read(min(size, 1 << 20))
            if not data:
                raise ConnectionError("the file broke off")
            size -= len(data)
            yield data

    def video(self, query):
        global state
        try:
            seconds, limit = (float(query[k][0]) for k in ("seconds", "limit"))
        except (KeyError, ValueError):
            return self.answer(400)
        with open("/tmp/video.mp4", "wb") as f:
            for data in self.pieces():
                f.write(data)
        state = {"state": "running"}
        threading.Thread(target=look, args=("/tmp/video.mp4", seconds, limit), daemon=True).start()
        self.answer(202)

    def do_GET(self):
        if self.path == "/places" and found:
            return self.answer(200, found, content_type="application/json")
        self.answer(200, json.dumps(state).encode(), content_type="application/json")

    def do_POST(self):
        at = urlsplit(self.path)
        if at.path == "/video" and models is not None and state["state"] == "ready":
            return self.video(parse_qs(at.query))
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
    if work in ("pictures", "video"):
        from check import Models

        models = Models("/models")
        state = {"state": "ready"}
    elif work == "measure":
        threading.Thread(target=measure, daemon=True).start()
    else:
        state = {"state": "failed", "error": "no work was named"}
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("PORT", "8080"))), Server).serve_forever()
