"""The check of a whole video: when its pictures are shown, that it keeps to its time, and how the server takes and gives it."""
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import numpy as np

import server
import video


def track(n, blur):
    return dict(n=n, box=[[10, 20, 50, 90]] * len(n), blur=np.array(blur))


class TheVideo(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        cls.file = Path(cls.folder.name) / "v.mp4"
        # A phone's video: 10 pictures a second, and 30 from the middle on. In parts, like ours
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=160x90:r=30:d=4", "-vf", "select='gte(t,2)+not(mod(n,3))'", "-fps_mode", "vfr", "-movflags", "frag_keyframe+empty_moov", "-y", str(cls.file)], check=True)

    @classmethod
    def tearDownClass(cls):
        cls.folder.cleanup()

    def test_the_times_are_those_at_which_the_pictures_are_shown(self):
        _, frames, at = video.timed(self.file, 4, 60)
        self.assertEqual(len(list(frames)), 80)
        self.assertEqual([at[0], at[1], at[20], at[21]], [0, 100, 2000, 2033])
        with mock.patch.object(video, "check", lambda frames, fps, models: (list(frames), [track([0, 20, 79], [True, True, False]), track([3], [False])])[1]):
            found = json.loads(video.check_video(self.file, 4, 60, None))
        self.assertEqual(found["tracks"][0], {"at": [0, 2000, 3967], "box": [[0.0625, 0.2222, 0.3125, 1.0]] * 3, "blur": [True, True, False]})
        self.assertEqual(len(found["tracks"]), 2, "who is not blurred is told as well")

    def test_no_woman_is_no_places(self):
        with mock.patch.object(video, "check", lambda frames, fps, models: (list(frames), [track([0], [False])])[1]):
            self.assertIsNone(video.check_video(self.file, 4, 60, None))

    def test_a_file_that_breaks_off_is_no_answer(self):
        with mock.patch.object(video, "check", lambda frames, fps, models: (list(frames), [])[1]), self.assertRaises(ValueError):
            video.check_video(self.file, 60, 600, None)
        with self.assertRaises(ValueError):
            video.timed("/nowhere.mp4", 4, 60)

    def test_ends_early_once_it_is_clear_that_it_takes_far_too_long(self):
        def read(per_picture, limit):
            now = [0.0]
            _, frames, at = video.timed(self.file, 4, limit, lambda: now[0])
            for _ in frames:
                now[0] += per_picture
            return at

        self.assertEqual(len(read(1, 100)), 80)
        with self.assertRaises(video.TooLong):
            read(1, 30)
        _, frames, at = video.timed(self.file, 4, 30, iter(range(1000)).__next__)
        with self.assertRaises(video.TooLong):
            list(frames)
        self.assertLess(len(at), 8, "after a tenth of its time, not at the end of it")


class TheServer(unittest.TestCase):
    def setUp(self):
        self.http = ThreadingHTTPServer(("127.0.0.1", 0), server.Server)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        server.models, server.state, server.found = object(), {"state": "ready"}, None

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()

    def ask(self, method, path, body=None):
        c = HTTPConnection("127.0.0.1", self.http.server_port, timeout=10)
        c.request(method, path, body, encode_chunked=not isinstance(body, (bytes, type(None))), headers={} if isinstance(body, (bytes, type(None))) else {"transfer-encoding": "chunked"})
        r = c.getresponse()
        return r.status, r.read()

    def end(self):
        for _ in range(100):
            state = json.loads(self.ask("GET", "/status")[1])
            if state["state"] != "running":
                return state
            time.sleep(0.02)

    def test_takes_a_video_with_and_without_a_length_and_gives_the_places(self):
        data = os.urandom(3_000_000)
        for body in (data, iter([data[:5], data[5:2_000_000], data[2_000_000:]])):
            server.state, server.found = {"state": "ready"}, None
            got = []
            with mock.patch.object(video, "check_video", lambda path, seconds, limit, models: (got.extend([Path(path).read_bytes(), seconds, limit]), b"{}")[1]):
                self.assertEqual(self.ask("POST", "/video?seconds=4.5&limit=60", body)[0], 202)
                self.assertEqual(self.end(), {"state": "women"})
            self.assertEqual(got, [data, 4.5, 60])
            self.assertEqual(self.ask("GET", "/places"), (200, b"{}"))
            self.assertEqual(self.ask("POST", "/video?seconds=1&limit=1", b"x")[0], 400, "one video, once")

    def test_tells_how_it_ended(self):
        def fails(error):
            def run(*_):
                raise error
            return run

        for run, state in ((lambda *_: None, "none"), (fails(video.TooLong()), "long"), (fails(ValueError("x")), "failed")):
            server.state = {"state": "ready"}
            with mock.patch.object(video, "check_video", run):
                self.ask("POST", "/video?seconds=1&limit=1", b"x")
                self.assertEqual(self.end()["state"], state)


if __name__ == "__main__":
    unittest.main()
