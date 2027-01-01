"""
What the check costs on this machine: the real check on the clips beside it, the encode of the blurred version,
and the reduced models' times. Prints one line of JSON, numbers only.

usage: measure.py <models> <clips> [seconds of each clip]
"""
import itertools
import json
import os
import platform
import resource
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort

from check import Models, check, pictures

CPU = lambda: sum(resource.getrusage(w).ru_utime + resource.getrusage(w).ru_stime for w in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN))


def encode(clip, seconds):
    """The three sizes of a fully blurred picture: the most the blurred version can take."""
    t, c = time.perf_counter(), CPU()
    sizes = "[0:v]boxblur=20:2,split=3[a][b][c];[a]scale=-2:1080[x];[b]scale=-2:720[y];[c]scale=-2:360[z]"
    out = [a for k in "xyz" for a in ("-map", f"[{k}]", "-c:v", "libx264", "-preset", "veryfast", "-f", "null", "-")]
    subprocess.run(["ffmpeg", "-v", "error", "-threads", "4", "-t", str(seconds), "-i", str(clip), "-filter_complex", sizes, *out], check=True)
    return {"wall": round(time.perf_counter() - t, 1), "cpu": round(CPU() - c, 1), "seconds": seconds}


def one_look(folder, name):
    o = ort.SessionOptions()
    o.intra_op_num_threads, o.inter_op_num_threads = 4, 1
    s = ort.InferenceSession(str(folder / f"{name}.onnx"), o, providers=["CPUExecutionProvider"])
    x = np.random.default_rng(0).random((4, 3, 224, 224), np.float32) * 2 - 1
    times = []
    for i in range(6):
        t = time.perf_counter()
        s.run(None, {"x": x})
        times.append((time.perf_counter() - t) / 4)
    return round(float(np.median(times[1:])), 3)


def main(models, clips, limit):
    started = time.perf_counter()
    m = Models(models)
    out = {"cpus": os.cpu_count(), "machine": platform.machine(), "load": round(time.perf_counter() - started, 1), "clips": {}}
    for clip in sorted(clips.glob("*.mp4")):
        fps, frames = pictures(clip)
        for d in (m.time, m.count):
            d.update(dict.fromkeys(d, 0))
        t, c, n = time.perf_counter(), CPU(), itertools.count()
        tracks = check((f for f, _ in zip(itertools.islice(frames, int(limit * fps)), n)), fps, m)
        seconds = next(n) / fps
        wall = time.perf_counter() - t
        out["clips"][clip.stem] = {
            "seconds": round(seconds, 1), "wall": round(wall, 1), "cpu": round(CPU() - c, 1), "hours_an_hour": round(wall / seconds, 2),
            "time": {k: round(v, 1) for k, v in m.time.items()}, "count": dict(m.count), "followed": len(tracks), "blurred": sum(bool(k["blur"].any()) for k in tracks),
        }
    out["encode"] = encode(next(iter(sorted(clips.glob("*.mp4")))), min(30, limit))
    del m
    out["one_look"] = {name: one_look(models, name) for name in ("small", "small_int8", "large", "large_int8")}
    out["total"] = round(time.perf_counter() - started, 1)
    print(json.dumps(out), flush=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]), float(sys.argv[3]) if len(sys.argv) > 3 else 1e9)
