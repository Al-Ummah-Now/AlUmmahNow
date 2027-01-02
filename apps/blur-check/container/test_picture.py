"""The check of one picture, with stand-in models. Run: python test_picture.py"""
import io
import json
import os
import socket
import subprocess
import sys
import time
import unittest
import urllib.request

import cv2
import numpy as np
from PIL import Image

import check as c
import picture as P

BOX = (60, 40, 140, 190)


class Fake:
    """A person at BOX in every picture, and a man beside her."""

    def __init__(self, p=(1.0, 0.0), nobody=0.0, age=None, girl=-1.0, from_look=0, sure=0.9):
        self.p, self.nobody, self.age, self.girl, self.from_look, self.looks, self.sure = p, nobody, age, girl, from_look, 0, sure

    def people(self, frame):
        self.looks += 1
        if self.looks <= self.from_look:
            return np.zeros((0, 4)), np.zeros(0)
        return np.array([BOX, (200, 40, 260, 190)], float), np.array([self.sure, 0.9])

    def women(self, pictures, earlier=None):
        n = len(pictures)
        return np.array(self.p[:n]), np.full(n, self.nobody), np.full(n, self.girl)

    def under_ten(self, frame, boxes, asked):
        return [self.age] * len(asked)


def photo(seed=0):
    return Image.fromarray(np.random.default_rng(seed).integers(0, 255, (20, 30, 3), np.uint8).repeat(10, 0).repeat(10, 1))


def file(image, kind="PNG", **how):
    out = io.BytesIO()
    image.save(out, kind, **how)
    return out.getvalue()


def opened(copy):
    return np.asarray(Image.open(io.BytesIO(copy[0])).convert("RGB")).astype(int)


class Still(unittest.TestCase):
    def test_only_the_woman_is_blurred_and_nothing_of_her_is_left(self):
        before = np.asarray(photo()).astype(int)
        copy = P.check_picture(file(photo()), Fake())
        self.assertEqual(copy[1], "jpg")
        after = opened(copy)
        x0, y0, x1, y1 = BOX
        self.assertLess(after[y0:y1, x0:x1].std(), before[y0:y1, x0:x1].std() / 2)
        # No edge of ten pixels is left anywhere in her, up to the border of the box
        self.assertLess(np.abs(np.diff(after[y0:y1, x0:x1], axis=1)).max(), 40)
        self.assertLess(np.abs(after[40:190, 200:260] - before[40:190, 200:260]).mean(), 14, "the man is as he was, but for JPEG")

    def test_no_woman_no_copy(self):
        for models in (Fake(p=(0.1, 0.0)), Fake(p=(0.5, 0.0), nobody=0.95), Fake(from_look=9)):
            self.assertIsNone(P.check_picture(file(photo()), models))

    def test_a_weak_find_is_nobody_in_a_still_picture(self):
        # The stand-in looks answer in the order asked, so the one left is the man
        self.assertIsNone(P.check_picture(file(photo()), Fake(p=(0.0,), sure=0.29)))
        self.assertIsNotNone(P.check_picture(file(photo()), Fake(sure=0.31)))

    def test_a_young_girl_by_the_one_setting(self):
        shown = lambda young, **how: P.check_picture(file(photo()), Fake(**how), young) is None
        self.assertTrue(shown("sure", age=0.95))
        for how in (dict(age=0.85), dict(age=None, girl=1.0), dict(age=None)):
            self.assertFalse(shown("sure", **how), how)
        self.assertTrue(shown("cant_tell", age=None, girl=1.0))
        self.assertTrue(shown("cant_tell", age=0.6, girl=1.0))
        for how in (dict(age=0.3, girl=1.0), dict(age=None, girl=-1.0)):
            self.assertFalse(shown("cant_tell", **how), how)
        with self.assertRaises(ValueError):
            shown("perhaps")

    def test_reads_it_upright_on_white_and_not_too_large(self):
        turned = Image.Exif()
        turned[0x0112] = 6
        self.assertEqual(P.read(file(photo(), "JPEG", exif=turned))[0][0].shape[:2], (300, 200))
        self.assertTrue((P.read(file(Image.new("RGBA", (20, 10), (0, 0, 0, 0))))[0][0] == 255).all())
        self.assertEqual(P.read(file(Image.new("RGB", (5120, 2000)), "JPEG"))[0][0].shape[:2], (1000, 2560))

    def test_a_file_it_cannot_read_says_so(self):
        for data in (b"", b"GIF89a", file(photo())[:200], b"<svg/>"):
            with self.assertRaises(P.Unreadable):
                P.check_picture(data, Fake())


class Moving(unittest.TestCase):
    def gif(self, n, kind="GIF", duration=100):
        frames = [photo(3)] * (n - 1)
        # One different point each, or the file keeps a single picture
        frames = [f.copy() for f in frames] + [photo(3).copy()]
        for i, f in enumerate(frames):
            f.putpixel((299, i), (i, 255, 0))
        return file(frames[0], kind, save_all=True, append_images=frames[1:], duration=duration, loop=0)

    def test_stays_a_moving_picture_with_her_blurred_in_every_frame(self):
        for kind in ("GIF", "WEBP"):
            copy = P.check_picture(self.gif(12, kind), Fake())
            self.assertEqual(copy[1], kind.lower())
            im = Image.open(io.BytesIO(copy[0]))
            self.assertEqual(im.n_frames, 12)
            before = np.asarray(photo(3)).astype(int)[40:190, 60:140].std()
            for i in range(12):
                im.seek(i)
                self.assertLess(np.asarray(im.convert("RGB")).astype(int)[40:190, 60:140].std(), before / 2, (kind, i))

    def test_somebody_found_only_later_is_blurred_from_the_look_before(self):
        on = []
        keep = P.blur
        P.blur = lambda f, b: on.append(len(b)) or f
        try:
            P.check_picture(self.gif(40), Fake(from_look=5))
        finally:
            P.blur = keep
        # Looks every 2 pictures: first seen at picture 10
        self.assertGreaterEqual(len(on), 32)

    def test_no_woman_no_copy(self):
        self.assertIsNone(P.check_picture(self.gif(12), Fake(p=(0.0, 0.0))))


class Server(unittest.TestCase):
    def test_without_named_work_it_does_nothing(self):
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        env = {k: v for k, v in os.environ.items() if k != "WORK"} | {"PORT": str(port)}
        run = subprocess.Popen([sys.executable, "server.py"], cwd=os.path.dirname(os.path.abspath(__file__)), env=env)
        try:
            for _ in range(50):
                time.sleep(0.1)
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/status", timeout=2) as res:
                        self.assertEqual(json.load(res), {"state": "failed", "error": "no work was named"})
                    return
                except OSError:
                    continue
            self.fail("the server did not start")
        finally:
            run.kill()
            run.wait()


if __name__ == "__main__":
    unittest.main()
