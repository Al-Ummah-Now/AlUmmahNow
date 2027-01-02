"""
The check of a video for women (wiki AUN-BLUR-WOMEN, section 4): find people in five pictures a second, follow
each one until the picture cuts, and ask of each, about twice a second, whether it is a woman. A larger model is
asked only where the small one is unsure. A doubt blurs.

Runs on the processor alone, on four threads like the container has. No picture, face or vector is kept: the
result says where and when to blur, and nothing about who it is.
"""
import os
import time
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort
from scipy.optimize import linear_sum_assignment

ort.disable_telemetry_events()

LOOKS_A_SECOND = 5
START = 0.30  # the finder is this sure when it starts to follow somebody
FOLLOW = 0.15
ASK_EVERY = 0.6  # seconds between two looks at the same person
UNSURE = (0.15, 0.90)  # the small model's answers between which the large one decides
BLUR_FROM = 0.34
# Not a person at all, unless the answers say a woman: of somebody small, dark or cut off the descriptions often say "nobody"
NOBODY = 0.90
A_WOMAN = 0.60
NEAR = 2.5  # seconds of looks that decide one moment
GAP = 2.0  # seconds between two blurred moments that are blurred as well
# Two looks less alike than this start everybody again. It is strict: a dark picture or a moving camera does it too. A
# gentler rule was counted on 25 clips (wiki page): a fifth fewer looks, as many women, but 90 men blurred instead of 83
SAME_SCENE = 0.8
# The large model's answer about somebody is used again for so many seconds, where the small model sees the same person at
# the same place. Counted on 39 clips (docs/features/blur-women.md): a quarter less time, one woman of 534 more missed
SAME_ANSWER = 1.2
ALIKE = 0.95  # how alike two looks of the small model are, at least, to be the same person
SAME_PLACE = 0.3  # how much the two places overlap, at least
BATCH = 16

# Girls up to about 10 may be shown. This one setting says when (owner, 2027-01-01): "sure" shows her only when her face
# says so; "cant_tell" also shows whoever looks more like a girl than a woman and has no clear sign of more than 10 years.
# Counted on 25 clips: "sure" showed 2 of 27 young girls and no woman; "cant_tell" 16 of 27, and 14 of 280 women
YOUNG_RULES = ("sure", "cant_tell")
YOUNG = os.environ.get("BLUR_YOUNG_GIRLS", "sure")
YOUNG_LOOKS = 2  # so many looks at the face, or nothing is said about the age
YOUNG_SURE = 0.80  # the mean chance, over those looks, that she is under 10
FACE = 24  # pixels; a smaller face tells no age


def nobody_there(nobody, p):
    """Is what the finder found no person at all? By how likely nobody, and how likely a woman."""
    return nobody > NOBODY and p < A_WOMAN


def overlap(a, b):
    i = max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))
    return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i + 1e-6)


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


class Earlier:
    """
    The looks of the last moments, so that the large model is not asked about the same person again and again. An answer is
    only taken from the look that is the most alike of everybody's, and only if that one was at this place. So two people who
    change places don't get each other's answer: the most alike look of each is then at the other place, and the large model is asked.
    """

    def __init__(self, fps):
        self.far = SAME_ANSWER * fps
        self.looks = []  # (picture, place, vector, the large model's answer or None, the picture it was given at)
        self.now, self.boxes = [], []

    def at(self, n, boxes):
        """The next looks are at these places of picture `n`."""
        self.looks = [x for x in self.now + self.looks if x[0] >= n - self.far]  # the newest first: it wins a tie
        self.n, self.boxes, self.now = n, boxes, []

    def answer(self, i, e):
        """The large model's answer for person `i`, and when it was given, or None."""
        if not self.looks:
            return None
        like = np.array([x[2] for x in self.looks]) @ e
        _, box, _, p, given = self.looks[int(like.argmax())]
        if like.max() < ALIKE or p is None or given < self.n - self.far or overlap(box, self.boxes[i]) < SAME_PLACE:
            return None
        return p, given

    def keep(self, i, e, p=None, given=None):
        self.now.append((self.n, self.boxes[i], e, p, self.n if given is None else given))


class Models:
    def __init__(self, folder, steps=Path(__file__).with_name("steps.npz"), threads=4):
        o = ort.SessionOptions()
        o.intra_op_num_threads, o.inter_op_num_threads = threads, 1
        load = lambda name: ort.InferenceSession(str(Path(folder) / f"{name}.onnx"), o, providers=["CPUExecutionProvider"])
        self.finder, self.small, self.large = load("finder"), load("small"), load("large")
        self.side = self.finder.get_inputs()[0].shape[-1]  # of the picture the finder reads
        self.age = load("age")
        self.faces = cv2.FaceDetectorYN.create(str(Path(folder) / "faces.onnx"), "", (320, 320), 0.6, 0.3, 50)
        self.steps = {k: v for k, v in np.load(steps).items()}
        self.time = {"find": 0.0, "small": 0.0, "large": 0.0, "age": 0.0}
        self.count = {"find": 0, "small": 0, "large": 0, "age": 0}

    def _run(self, what, model, x, n):
        t = time.perf_counter()
        r = model.run(None, {"x": x})
        self.time[what] += time.perf_counter() - t
        self.count[what] += n
        return r

    def people(self, frame):
        h, w = frame.shape[:2]
        x = cv2.cvtColor(cv2.resize(frame, (self.side, self.side)), cv2.COLOR_BGR2RGB).transpose(2, 0, 1)[None].astype(np.float32) / 255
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

    def women(self, pictures, earlier=None):
        """
        For each picture: how likely a woman or girl, how likely nobody, and by how much it looks more like a girl than a woman.
        `earlier`: the looks before these, in a video.
        """
        t = self.steps
        e = self._vectors("small", self.small, pictures)
        w = self._words(e, "w")
        words = (w[:, 0] + w[:, 2]) / (w[:, :4].sum(1) + 1e-9)
        p = sigmoid(0.5 * (e @ t["small"] + t["small_b"]) + 0.5 * logit(words))
        ask = np.flatnonzero((p >= UNSURE[0]) & (p <= UNSURE[1]))
        p = np.where(p < UNSURE[0], 0.0, np.where(p > UNSURE[1], 1.0, p))
        known = {i: a for i in ask if (a := earlier.answer(i, e[i]))} if earlier else {}
        for i, (answer, _) in known.items():
            p[i] = answer
        new = [i for i in ask if i not in known]
        if new:
            p[new] = sigmoid(self._vectors("large", self.large, [pictures[i] for i in new]) @ t["large"] + t["large_b"])
        if earlier:
            unsure = {*ask.tolist()}
            for i in range(len(pictures)):
                earlier.keep(i, e[i], *(known.get(i) or ((p[i],) if i in unsure else ())))
        g = self._words(e, "g")
        return p, g[:, 4], g[:, 2] - g[:, 0]

    def under_ten(self, frame, boxes, asked):
        """How likely each asked person is under 10 years old, by the face. None: no face to see. `boxes`: everybody, so that a face goes to its own person."""
        h, w = frame.shape[:2]
        # Faces are found as well in a smaller picture, and a very large one takes long
        scale = min(1, 1280 / max(h, w))
        small = cv2.resize(frame, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_AREA) if scale < 1 else frame
        self.faces.setInputSize((small.shape[1], small.shape[0]))
        found = self.faces.detect(small)[1]
        whose, pictures = [], []
        for x, y, fw, fh in [] if found is None else found[:, :4] / scale:
            cx, cy = x + fw / 2, y + fh / 2
            near = [(abs(cy - b[1]) + abs(cx - (b[0] + b[2]) / 2), i) for i, b in enumerate(boxes) if b[0] < cx < b[2] and b[1] < cy < b[1] + (b[3] - b[1]) / 2]
            if min(fw, fh) < FACE or not near or min(near)[1] not in asked:
                continue
            m = max(fw, fh) * 0.75
            c = frame[int(max(0, cy - m)) : int(cy + m) + 1, int(max(0, cx - m)) : int(cx + m) + 1]
            pictures.append(cv2.cvtColor(cv2.resize(c, (224, 224), interpolation=cv2.INTER_AREA if 2 * m > 224 else cv2.INTER_CUBIC), cv2.COLOR_BGR2RGB))
            whose.append(min(near)[1])
        young = dict.fromkeys(asked)
        if pictures:
            p = self._vectors("age", self.age, pictures)
            p = np.exp(p - p.max(1, keepdims=True))
            young.update(zip(whose, (p[:, :2].sum(1) / p.sum(1)).tolist()))
        return [young[i] for i in asked]


def blurred(track, fps, young=YOUNG):
    """The moments of a followed person that are blurred."""
    if nobody_there(np.mean(track["nobody"]), np.mean(track["p"])):
        return np.zeros(len(track["n"]), bool)
    n, at = np.array(track["n"]), np.array(track["at"])
    far = np.abs(at[None] - n[:, None])
    near = (far <= NEAR * fps).astype(float)
    none = near.sum(1) == 0
    near[none] = far[none] == far[none].min(1, keepdims=True)
    age = np.mean(track["young"]) if len(track["young"]) >= YOUNG_LOOKS else None
    if age is not None and age >= YOUNG_SURE:
        return np.zeros(len(n), bool)
    on = (near @ np.array(track["p"])) / near.sum(1) > BLUR_FROM
    if young == "cant_tell" and (age is None or age > 0.5):
        on &= (near @ np.array(track["girl"])) <= 0
    hits = np.flatnonzero(on)
    for a, b in zip(hits, hits[1:]):
        if (n[b] - n[a]) / fps <= GAP:
            on[a:b] = True
    return on


def check(frames, fps, models, young=YOUNG):
    """`frames`: the video's pictures in order (BGR). Gives every followed person's places, and which are blurred."""
    if young not in YOUNG_RULES:
        raise ValueError("unknown rule for young girls")
    step = max(1, round(fps / LOOKS_A_SECOND))
    tracks, live = [], []
    before = look = last = None
    cut_at, looked = 0, -1
    earlier = Earlier(fps)

    def see(n, frame):
        nonlocal live, look, looked
        looked = n
        z = cv2.resize(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), (48, 27), interpolation=cv2.INTER_AREA).astype(np.float32)
        z = (z - z.mean()) / (z.std() + 4)
        if look is not None and float((z * look).mean()) < SAME_SCENE:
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
                k = dict(n=[n], box=[boxes[j]], at=[], p=[], nobody=[], girl=[], young=[])
                tracks.append(k)
                live.append(k)
        live = [k for k in live if n - k["n"][-1] <= fps]
        ask = [k for k in live if k["n"][-1] == n and (not k["at"] or n - k["at"][-1] >= ASK_EVERY * fps)]
        if ask:
            earlier.at(n, [k["box"][-1] for k in ask])
            looks = list(zip(*models.women([body(frame, k["box"][-1]) for k in ask], earlier)))
            for k, (p, nobody, girl) in zip(ask, looks):
                k["at"].append(n)
                k["p"].append(float(p))
                k["nobody"].append(float(nobody))
                k["girl"].append(float(girl))
            # The age is asked only of those who would be blurred
            women = [i for i, look in enumerate(looks) if look[0] > BLUR_FROM]
            if women:
                for i, age in zip(women, models.under_ten(frame, [k["box"][-1] for k in ask], women)):
                    if age is not None:
                        ask[i]["young"].append(age)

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
            live, cut_at, earlier = [], n, Earlier(fps)
        if cut or (n - cut_at) % step == 0:
            see(n, frame)
        before, last = small, frame
    if n >= 0 and looked != n:
        see(n, last)
    for k in tracks:
        k["blur"] = blurred(k, fps, young)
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
