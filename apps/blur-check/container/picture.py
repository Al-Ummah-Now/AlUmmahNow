"""
One uploaded picture: is there a woman in it, and the copy with her blurred. A moving one (GIF, WebP) is checked like
a video. Nothing is kept: the picture comes in, the answer goes out.
"""
import io

import cv2
import numpy as np
from PIL import Image, ImageOps, ImageSequence

import check as c

MAX_PIXELS = 50_000_000
MAX_FRAMES = 400
MAX_SIDE = 2560  # of the copy
CELLS = 12  # the longer side of a blurred person is no more than so many spots
# One picture has one look at the face, so it must say more. Held-out photos: 1 of 632 girls of 10 to 19 passes, no woman
YOUNG_ONE_LOOK = 0.90
Image.MAX_IMAGE_PIXELS = MAX_PIXELS


class Unreadable(Exception):
    pass


def read(data):
    """Every picture in the file (BGR, upright, on white where it is transparent) how long each is shown in milliseconds, and the file's format."""
    try:
        with Image.open(io.BytesIO(data)) as im:
            if im.width * im.height > MAX_PIXELS or getattr(im, "n_frames", 1) > MAX_FRAMES:
                raise Unreadable("too large")
            size = np.array(im.size) * min(1, MAX_SIDE / max(im.size))
            moving = getattr(im, "n_frames", 1) > 1 and im.format in ("GIF", "WEBP")
            if moving and size.prod() * im.n_frames > 4 * MAX_PIXELS:
                size = size * (4 * MAX_PIXELS / (size.prod() * im.n_frames)) ** 0.5
            size = tuple(int(max(1, round(v))) for v in size)
            frames, times = [], []
            for one in ImageSequence.Iterator(im) if moving else [im]:
                times.append(max(20, int(one.info.get("duration") or 100)))
                rgba = (one if moving else ImageOps.exif_transpose(one)).convert("RGBA")
                flat = Image.alpha_composite(Image.new("RGBA", rgba.size, "white"), rgba).convert("RGB")
                to = size if (flat.width > flat.height) == (size[0] > size[1]) else size[::-1]
                frames.append(cv2.cvtColor(np.asarray(flat.resize(to, Image.LANCZOS) if flat.size != to else flat), cv2.COLOR_RGB2BGR))
            return frames, times, im.format.lower()
    except Unreadable:
        raise
    except Exception as e:  # a broken file fails in as many ways as there are formats
        raise Unreadable(type(e).__name__) from e


def blur(frame, boxes):
    """The whole person becomes a few soft spots of colour; the edge fades out around them, never into them."""
    out = frame.astype(np.float32)
    H, W = frame.shape[:2]
    for x0, y0, x1, y1 in boxes:
        pad = 0.04 * max(x1 - x0, y1 - y0)
        a, b, e, f = int(max(0, x0 - 2 * pad)), int(max(0, y0 - 2 * pad)), int(min(W, x1 + 2 * pad + 1)), int(min(H, y1 + 2 * pad + 1))
        part = out[b:f, a:e]
        h, w = part.shape[:2]
        k = CELLS / max(h, w)
        spots = cv2.resize(part, (max(1, round(w * k)), max(1, round(h * k))), interpolation=cv2.INTER_AREA)
        soft = np.clip(cv2.resize(spots, (w, h), interpolation=cv2.INTER_CUBIC), 0, 255)
        ys, xs = np.mgrid[b:f, a:e]
        away = np.maximum(np.maximum(x0 - xs, xs - x1), np.maximum(y0 - ys, ys - y1)).clip(0)
        mask = np.clip(1 - away / (2 * pad + 1e-6), 0, 1)[..., None]
        out[b:f, a:e] = soft * mask + part * (1 - mask)
    return out.round().astype(np.uint8)


def women_in(frame, models, young):
    """The boxes to blur in a still picture."""
    boxes, sure = models.people(frame)
    boxes = boxes[sure > c.START]  # the weaker finds only help to follow somebody
    if not len(boxes):
        return []
    p, nobody, girl = models.women([c.body(frame, b) for b in boxes])
    asked = [i for i in range(len(boxes)) if p[i] > c.BLUR_FROM and not c.nobody_there(nobody[i], p[i])]
    shown = set()
    for i, age in zip(asked, models.under_ten(frame, boxes, asked) if asked else []):
        if (age is not None and age >= YOUNG_ONE_LOOK) or (young == "cant_tell" and girl[i] > 0 and (age is None or age > 0.5)):
            shown.add(i)
    return [boxes[i] for i in asked if i not in shown]


def check_picture(data, models, young=c.YOUNG):
    """None: no woman. Else the copy and its type: a moving one stays what it was, a still one is a JPEG."""
    if young not in c.YOUNG_RULES:
        raise ValueError("unknown rule for young girls")
    frames, times, kind = read(data)
    if len(frames) == 1:
        boxes = women_in(frames[0], models, young)
        if not boxes:
            return None
        ok, copy = cv2.imencode(".jpg", blur(frames[0], boxes), [cv2.IMWRITE_JPEG_QUALITY, 88])
        return copy.tobytes(), "jpg"
    fps = min(50, max(1, 1000 / (sum(times) / len(times))))
    on = [[] for _ in frames]
    step = max(1, round(fps / c.LOOKS_A_SECOND))
    for k in c.check(frames, fps, models, young):
        # She may have come just after the look before, and gone just before the next
        n = np.arange(max(0, k["n"][0] - step), min(len(frames), k["n"][-1] + step + 1))
        places = np.stack([np.interp(n, k["n"], np.array(k["box"])[:, i]) for i in range(4)], 1)
        near = np.minimum(len(k["n"]) - 1, np.searchsorted(k["n"], n))  # the look after, or the one on it
        before = np.maximum(0, np.searchsorted(k["n"], n, side="right") - 1)
        for i, m in enumerate(n):
            if k["blur"][near[i]] or k["blur"][before[i]]:
                on[m].append(places[i])
    # Slow or short ones have few looks: each picture of them is asked by itself too
    if len(frames) <= 2 * fps:
        for i in sorted({0, len(frames) // 2, len(frames) - 1}):
            if not on[i]:
                on[i] = women_in(frames[i], models, young)
    if not any(on):
        return None
    out = io.BytesIO()
    done = [Image.fromarray(cv2.cvtColor(blur(f, b) if b else f, cv2.COLOR_BGR2RGB)) for f, b in zip(frames, on)]
    how = {} if kind == "gif" else {"quality": 75, "method": 2}
    done[0].save(out, kind, save_all=True, append_images=done[1:], duration=times, loop=0, **how)
    return out.getvalue(), kind
