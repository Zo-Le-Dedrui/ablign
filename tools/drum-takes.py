"""Doubled drum parts with known hit times, for
`speech-check.ts --sung <folder> --material drums`.

Two performances of one part, each on its own kit: kick, snare, hats, toms and
crash, with their own timing, touch and room, and now and then a hit missing.

    pip install numpy scipy
    python tools/drum-takes.py <folder> [takes per kind]
"""
import json, os, sys
from concurrent.futures import ProcessPoolExecutor
import numpy as np
from scipy.io import wavfile
from scipy.signal import butter, fftconvolve, sosfilt

FS = 44100
KINDS = ["rock beat", "sixteenth hats", "fills", "half time", "percussion loop"]


def band(x, low, high):
    return sosfilt(butter(2, [low, high], "band", fs=FS, output="sos"), x)


def kit(rng):
    """One kit: a function from drum name and level to a hit."""
    u = rng.uniform
    kick, drop, snare, snap = u(45, 62), u(60, 160), u(170, 230), u(0.4, 0.9)
    hat, ring, toms = u(6000, 8500), u(0.02, 0.045), u(0.85, 1.15)

    def hit(drum, level):
        def t(seconds): return np.arange(int(seconds * FS)) / FS
        def noise(n): return rng.normal(0, 1, n)
        if drum == "kick":
            s = t(0.35)
            f = kick + drop * np.exp(-s / 0.018)
            y = np.sin(2 * np.pi * np.cumsum(f) / FS) * np.exp(-s / 0.09)
            y += 0.25 * band(noise(len(s)), 2000, 6000) * np.exp(-s / 0.003)
        elif drum == "snare":
            s = t(0.3)
            y = 0.6 * np.sin(2 * np.pi * snare * s) * np.exp(-s / 0.04)
            y += snap * band(noise(len(s)), 1200, 9000) * np.exp(-s / 0.06)
        elif drum in ("hat", "open"):
            s = t(0.12 if drum == "hat" else 0.45)
            y = 0.35 * band(noise(len(s)), hat, 16000) * np.exp(-s / (ring if drum == "hat" else 0.13))
        elif drum == "crash":
            s = t(1.6)
            y = 0.45 * band(noise(len(s)), 3000, 15000) * np.exp(-s / 0.45)
        elif drum == "shaker":
            s = t(0.09)
            y = 0.3 * band(noise(len(s)), 5000, 12000) * np.minimum(1, s / 0.012) * np.exp(-s / 0.03)
        else:  # tom1..tom3, conga
            s = t(0.4)
            f = {"tom1": 180, "tom2": 130, "tom3": 90, "conga": 260}[drum] * toms
            y = np.sin(2 * np.pi * np.cumsum(f * (1 + 0.3 * np.exp(-s / 0.03))) / FS) * np.exp(-s / 0.1)
            y += 0.15 * band(noise(len(s)), 1000, 5000) * np.exp(-s / 0.005)
        y[:30] *= np.linspace(0, 1, 30)
        return y * level

    return hit


def pattern(rng, kind):
    """Drums struck at each sixteenth of one bar."""
    bar = [[] for _ in range(16)]
    if kind == "percussion loop":
        for i in range(16):
            if rng.random() < 0.85: bar[i].append(("shaker", 0.9 if i % 4 == 0 else 0.5))
            if rng.random() < 0.35: bar[i].append(("conga", rng.uniform(0.4, 0.9)))
        return bar
    for i in range(16):
        every = 1 if kind == "sixteenth hats" else 2
        if i % every == 0:
            bar[i].append(("open" if rng.random() < 0.06 else "hat", 0.9 if i % 4 == 0 else rng.uniform(0.4, 0.7)))
    for i in ([8] if kind == "half time" else [4, 12]): bar[i].append(("snare", 0.9))
    bar[0].append(("kick", 1))
    for i in (3, 6, 7, 10, 11, 14):
        if rng.random() < 0.3: bar[i].append(("kick", 0.85))
    for i in (2, 5, 9, 13, 15):
        if rng.random() < 0.15: bar[i].append(("snare", 0.2))
    if kind == "fills":
        for i in range(8, 16):
            bar[i] = [(["snare", "tom1", "tom2", "tom3"][(i - 8) // 2], rng.uniform(0.6, 1))]
    return bar


def play(rng, part, times, length):
    hit, out = kit(rng), np.zeros(int(length * FS) + 3 * FS)
    for (_, drums), at in zip(part, times):
        if at is None: continue
        for name, level in drums:
            y = hit(name, level * rng.uniform(0.8, 1.1))
            start = int((at + rng.normal(0, 0.001)) * FS)
            out[start:start + len(y)] += y
    seconds = rng.uniform(0.08, 0.3)
    room = rng.normal(0, 1, int(seconds * FS)) * np.exp(-np.arange(int(seconds * FS)) / FS / (seconds / 5))
    room /= np.sqrt((room ** 2).sum())
    out = out + rng.uniform(0.03, 0.2) * fftconvolve(out, room)[: len(out)]
    out = out[: int(length * FS)]
    out = out / np.abs(out).max() * 0.6 * 10 ** (rng.uniform(-6, 0) / 20)
    return out + rng.normal(0, 3e-4, len(out))


def build(job):
    folder, label, kind, index = job
    rng = np.random.default_rng([91, label == "tuning", KINDS.index(kind), index])
    step = 60 / rng.uniform(80, 135) / 4
    part, at = [], 0.5
    groove = pattern(rng, "rock beat" if kind == "fills" else kind)
    for n in range(3):
        bar = pattern(rng, "fills") if kind == "fills" and n == 1 else groove
        for i, drums in enumerate(bar):
            if n == 0 and i == 0 and kind != "percussion loop": drums = drums + [("crash", 0.8)]
            if drums: part.append((at + i * step, drums))
        at += 16 * step
    n, clock = len(part), np.array([p[0] for p in part])
    a = clock + rng.normal(0, 0.004, n)
    drift = np.interp(clock, np.linspace(0, clock[-1], 6), rng.normal(0, 0.022, 6))
    b = clock + drift + rng.normal(0, 0.009, n)
    dropped = rng.random(n) < 0.03
    dropped[0] = False
    length = at + 0.8
    x = play(rng, part, list(a), length)
    y = play(rng, part, [None if d else t for t, d in zip(b, dropped)], length)
    name = f"{label.replace(' ', '-')}_{KINDS.index(kind)}_{index:02d}"
    for end, z in (("guide", x), ("dub", y)):
        wavfile.write(os.path.join(folder, f"{name}_{end}.wav"), FS, z.astype(np.float32))
    return {"set": label, "kind": kind, "name": name,
            "truth": [[float(p), float(q)] for p, q, d in zip(a, b, dropped) if not d]}


if __name__ == "__main__":
    folder, takes = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 12
    os.makedirs(folder, exist_ok=True)
    jobs = [(folder, s, k, i) for s in ("tuning", "held out") for k in KINDS for i in range(takes)]
    with ProcessPoolExecutor() as pool:
        out = list(pool.map(build, jobs))
    json.dump(out, open(os.path.join(folder, "takes.json"), "w"))
    print(len(out), "takes in", folder)
