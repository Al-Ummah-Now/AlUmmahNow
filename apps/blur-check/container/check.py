"""
The check of a video for women (wiki AUN-BLUR-WOMEN, section 4): find people in five pictures a second, follow
each one until the picture cuts, and ask of each, about twice a second, whether it is a woman. A larger model is
asked only where the small one is unsure. A doubt blurs.

Runs on the processor alone, on four threads like the container has. No picture, face or vector is kept: the
result says where and when to blur, and nothing about who it is.
"""
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort
from scipy.optimize import linear_sum_assignment

LOOKS_A_SECOND = 5
START = 0.30  # the finder is this sure when it starts to follow somebody
FOLLOW = 0.20
ASK_EVERY = 0.6  # seconds between two looks at the same person
UNSURE = (0.15, 0.90)  # the small model's answers between which the large one decides
BLUR_FROM = 0.34
NOBODY = 0.80  # not a person at all
NEAR = 2.5  # seconds of looks that decide one moment
GAP = 2.0  # seconds between two blurred moments that are blurred as well
SAME_SCENE = 0.3  # two looks less alike than this are two scenes (a dissolve; a hard cut is seen between neighbours)
BATCH = 16


def overlap(a, b):
    i = max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))
    return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i + 1e-6)


def alike(a, b):
    """How alike two small grey pictures are, 1 for the same one. Their contrast does not matter, down to plain ones."""
    return (float((a * b).mean()) + 16) / float(np.sqrt((a.var() + 16) * (b.var() + 16)))


def sigmoid(z):
    return 1 / (1 + np.exp(-z))


def logit(p):
    p = np.clip(p, 1e-4, 1 - 1e-4)
    return np.log(p / (1 - p))


def body(frame, box):
    """The person's picture on a grey square."""
    x0, y0, x1, y1 = box
    w, h = x1 - x0, y1 - y0
    c = frame[int(max(0, y0 - 0.05 * h)) : int(y0 + min(h, w * 1.5)) + 1, int(max(0, x0 - 0.05 * w)) : int(x1 + 0.05 * w) + 1]
    m = max(c.shape[:2])
    p = np.full((m, m, 3), 127, np.uint8)
    y, x = (m - c.shape[0]) // 2, (m - c.shape[1]) // 2
    p[y : y + c.shape[0], x : x + c.shape[1]] = c
    p = cv2.resize(p, (224, 224), interpolation=cv2.INTER_AREA if m > 224 else cv2.INTER_CUBIC)
    return cv2.cvtColor(p, cv2.COLOR_BGR2RGB)


class Models:
    def __init__(self, folder, steps=Path(__file__).with_name("steps.npz"), threads=4):
        o = ort.SessionOptions()
        o.intra_op_num_threads, o.inter_op_num_threads = threads, 1
        load = lambda name: ort.InferenceSession(str(Path(folder) / f"{name}.onnx"), o, providers=["CPUExecutionProvider"])
        self.finder, self.small, self.large = load("finder"), load("small"), load("large")
        self.steps = {k: v for k, v in np.load(steps).items()}
        self.time = {"find": 0.0, "small": 0.0, "large": 0.0}
        self.count = {"find": 0, "small": 0, "large": 0}

    def _run(self, what, model, x, n):
        t = time.perf_counter()
        r = model.run(None, {"x": x})
        self.time[what] += time.perf_counter() - t
        self.count[what] += n
        return r

    def people(self, frame):
        h, w = frame.shape[:2]
        x = cv2.cvtColor(cv2.resize(frame, (640, 640)), cv2.COLOR_BGR2RGB).transpose(2, 0, 1)[None].astype(np.float32) / 255
        s, b = (r[0] for r in self._run("find", self.finder, x, 1))
        s, b = s[s > FOLLOW], b[s > FOLLOW]
        b = np.stack([(b[:, 0] - b[:, 2] / 2) * w, (b[:, 1] - b[:, 3] / 2) * h, (b[:, 0] + b[:, 2] / 2) * w, (b[:, 1] + b[:, 3] / 2) * h], 1)
        b = np.clip(b, 0, [w, h, w, h])
        keep = []
        for i in np.argsort(-s):
            if all(overlap(b[i], b[j]) < 0.7 for j in keep):
                keep.append(i)
        return b[keep], s[keep]

    def _vectors(self, what, model, pictures):
        out = []
        for i in range(0, len(pictures), BATCH):
            x = np.stack(pictures[i : i + BATCH]).astype(np.float32).transpose(0, 3, 1, 2) / 127.5 - 1
            out.append(self._run(what, model, x, len(x))[0])
        return np.vstack(out)

    def _words(self, e, kind):
        """How well each description fits: woman, man, girl, boy, nobody."""
        t = self.steps
        z = np.stack([(e @ t[f"{kind}_{k}"].T).max(1) * t["scale"] for k in ("woman", "man", "girl", "boy", "none")], 1)
        p = np.exp(z - z.max(1, keepdims=True))
        return p / p.sum(1, keepdims=True)

    def women(self, pictures):
        """For each picture: how likely a woman or girl, and how likely nobody."""
        t = self.steps
        e = self._vectors("small", self.small, pictures)
        w = self._words(e, "w")
        words = (w[:, 0] + w[:, 2]) / (w[:, :4].sum(1) + 1e-9)
        p = sigmoid(0.5 * (e @ t["small"] + t["small_b"]) + 0.5 * logit(words))
        ask = np.flatnonzero((p >= UNSURE[0]) & (p <= UNSURE[1]))
        p = np.where(p < UNSURE[0], 0.0, np.where(p > UNSURE[1], 1.0, p))
        if len(ask):
            p[ask] = sigmoid(self._vectors("large", self.large, [pictures[i] for i in ask]) @ t["large"] + t["large_b"])
        return p, self._words(e, "g")[:, 4]


def blurred(track, fps):
    """The moments of a followed person that are blurred."""
    if np.mean(track["nobody"]) > NOBODY:
        return np.zeros(len(track["n"]), bool)
    n, at = np.array(track["n"]), np.array(track["at"])
    far = np.abs(at[None] - n[:, None])
    near = (far <= NEAR * fps).astype(float)
    none = near.sum(1) == 0
    near[none] = far[none] == far[none].min(1, keepdims=True)
    on = (near @ np.array(track["p"])) / near.sum(1) > BLUR_FROM
    hits = np.flatnonzero(on)
    for a, b in zip(hits, hits[1:]):
        if (n[b] - n[a]) / fps <= GAP:
            on[a:b] = True
    return on


def check(frames, fps, models):
    """`frames`: the video's pictures in order (BGR). Gives every followed person's places, and which are blurred."""
    step = max(1, round(fps / LOOKS_A_SECOND))
    tracks, live = [], []
    before = look = last = None
    cut_at, looked = 0, -1

    def see(n, frame):
        nonlocal live, look, looked
        looked = n
        z = cv2.resize(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), (48, 27), interpolation=cv2.INTER_AREA).astype(np.float32)
        z -= z.mean()
        if look is not None and alike(z, look) < SAME_SCENE:
            live = []
        look = z
        boxes, sure = models.people(frame)
        used = set()
        if live and len(boxes):
            cost = np.array([[1 - overlap(k["box"][-1], b) for b in boxes] for k in live])
            for i, j in zip(*linear_sum_assignment(cost)):
                if cost[i, j] < 0.75:
                    live[i]["n"].append(n)
                    live[i]["box"].append(boxes[j])
                    used.add(j)
        for j in range(len(boxes)):
            if j not in used and sure[j] > START:
                k = dict(n=[n], box=[boxes[j]], at=[], p=[], nobody=[])
                tracks.append(k)
                live.append(k)
        live = [k for k in live if n - k["n"][-1] <= fps]
        ask = [k for k in live if k["n"][-1] == n and (not k["at"] or n - k["at"][-1] >= ASK_EVERY * fps)]
        if ask:
            for k, p, nobody in zip(ask, *models.women([body(frame, k["box"][-1]) for k in ask])):
                k["at"].append(n)
                k["p"].append(float(p))
                k["nobody"].append(float(nobody))

    n = -1
    for n, frame in enumerate(frames):
        small = cv2.cvtColor(cv2.resize(frame, (96, 54), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2HSV).astype(np.int16)
        cut = False
        if before is not None:
            d = np.abs(small - before).mean(axis=(0, 1))
            cut = (d[1] + d[2]) / 2 + min(d[0], 20) * 0.3 > 28 and n - cut_at > 4
        if cut:
            if looked != n - 1:
                see(n - 1, last)
            live, cut_at = [], n
        if cut or (n - cut_at) % step == 0:
            see(n, frame)
        before, last = small, frame
    if n >= 0 and looked != n:
        see(n, last)
    for k in tracks:
        k["blur"] = blurred(k, fps)
    return tracks


def pictures(path):
    """Reads a video file; gives its pictures a second and the pictures."""
    cap = cv2.VideoCapture(str(path))
    fps = cap.get(cv2.CAP_PROP_FPS)
    if not cap.isOpened() or not 1 <= fps <= 240:
        raise ValueError("unreadable video")

    def read():
        while True:
            ok, frame = cap.read()
            if not ok:
                return
            yield frame

    return fps, read()
