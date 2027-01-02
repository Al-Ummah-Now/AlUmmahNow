"""
The check of one whole video: where its women are and when, as the maker of the blurred version reads it
(apps/media/container/women.mjs). It keeps to the time it is given: once it is clear that it will need much more, it ends.
"""
import json
import time

import cv2
import numpy as np

from check import check

# So much of the time it may take is used before it is judged by what it came through; until then the start may mislead
JUDGE_AFTER = 0.1
FAR_TOO_LONG = 1.5


class TooLong(Exception):
    pass


def timed(path, seconds, limit, clock=time.monotonic):
    """The video's pictures a second, its pictures, and when each is shown (ms), which fills up while they are read."""
    cap = cv2.VideoCapture(str(path))
    fps = cap.get(cv2.CAP_PROP_FPS)
    if not cap.isOpened() or not 1 <= fps <= 240:
        raise ValueError("unreadable video")
    at, began = [], clock()

    def read():
        while True:
            ok, frame = cap.read()
            if not ok:
                return
            at.append(round(cap.get(cv2.CAP_PROP_POS_MSEC)))
            used, done = clock() - began, at[-1] / 1000
            if used > limit or (used > JUDGE_AFTER * limit and done > 0 and used * seconds / done > FAR_TOO_LONG * limit):
                raise TooLong()
            yield frame

    return fps, read(), at


def places(tracks, at, size):
    """Everybody the check followed; a place is left, top, right, bottom from 0 to 1."""
    h, w = size
    return [
        {"at": [at[n] for n in k["n"]], "box": (np.asarray(k["box"], float) / [w, h, w, h]).clip(0, 1).round(4).tolist(), "blur": [bool(b) for b in k["blur"]]}
        for k in tracks
    ]


def check_video(path, seconds, limit, models):
    """The places as JSON, or None where no woman is. `seconds`: how long the video is; `limit`: how long this may take."""
    fps, frames, at = timed(path, seconds, limit)
    size = []

    def seen():
        for frame in frames:
            size[:] = frame.shape[:2]
            yield frame

    tracks = check(seen(), fps, models)
    # A file that breaks off in the middle would leave the rest of the video unchecked without a word
    if not at or at[-1] < seconds * 1000 * 0.95 - 2000:
        raise ValueError("the video ends too early")
    if not any(k["blur"].any() for k in tracks):
        return None
    return json.dumps({"tracks": places(tracks, at, size)}, separators=(",", ":")).encode()
