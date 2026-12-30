"""Doubled guitar and bass parts with known note times, for
`speech-check.ts --sung <folder> --material instrument`.

Plucked strings are Karplus-Strong. The two takes play the same part with their
own timing, touch, pick position and tone, and now and then drop a note.

    pip install numpy scipy
    python tools/instrument-takes.py <folder> [takes per kind]
"""
import json, os, sys
from concurrent.futures import ProcessPoolExecutor
import numpy as np
from scipy.io import wavfile
from scipy.signal import butter, lfilter, sosfilt

FS = 44100
KINDS = ["strummed", "picked", "power chords", "sixteenths", "bass"]
CHORDS = [[40, 47, 52, 56, 59, 64], [45, 52, 57, 60, 64], [43, 47, 50, 55, 59, 67], [48, 52, 55, 60, 64], [50, 57, 62, 66]]
hz = lambda m: 440 * 2 ** ((m - 69) / 12)


def pluck(rng, midi, seconds, bright, place, damp):
    f = hz(midi) * 2 ** (rng.normal(0, 0.03) / 12)
    n = int(seconds * FS)
    period = FS / f - 0.5
    size = int(period)
    frac = period - size
    burst = lfilter([bright], [1, bright - 1], rng.uniform(-1, 1, size))
    comb = max(1, int(size * place))
    burst = burst - np.r_[np.zeros(comb), burst[:-comb]] if comb < size else burst
    x = np.zeros(n); x[:min(n, size)] = burst[:n]
    # String loop: fractional delay, averaging, decay.
    a = np.zeros(size + 3); a[0] = 1
    for k, w in ((0, (1 - frac) / 2), (1, 0.5), (2, frac / 2)): a[size + k] -= damp * w
    y = lfilter([1], a, x)
    fade = min(n, 200)
    y[-fade:] *= np.linspace(1, 0, fade)
    return y / (np.abs(y).max() + 1e-9)


def play(rng, part, times, length, kind):
    out = np.zeros(int(length * FS) + FS)
    bright, place = rng.uniform(0.35, 0.8), rng.uniform(0.1, 0.3)
    spread = rng.uniform(0.002, 0.007)
    for i, ((_, notes, _, muted, up), at) in enumerate(zip(part, times)):
        if at is None: continue
        later = next((t for t in times[i + 1:] if t is not None), length)
        seconds = max(0.05, min(later - at, 2.5)) + 0.01
        order = notes[::-1] if up else notes
        level = rng.uniform(0.6, 1)
        for k, note in enumerate(order):
            start = int((at + k * spread) * FS)
            y = pluck(rng, note, seconds, bright, place, 0.95 if muted else 0.996) * level
            out[start:start + len(y)] += y[: len(out) - start]
    out = out[: int(length * FS)]
    if kind in ("power chords", "sixteenths"):
        out = np.tanh(rng.uniform(4, 12) * out / np.abs(out).max())
    out = sosfilt(butter(2, rng.uniform(3500, 7000), fs=FS, output="sos"), out)
    out = sosfilt(butter(1, 70 if kind != "bass" else 30, "high", fs=FS, output="sos"), out)
    out = out / np.abs(out).max() * 0.5 * 10 ** (rng.uniform(-6, 0) / 20)
    return out + rng.normal(0, 3e-4, len(out))


def build(job):
    folder, label, kind, index = job
    rng = np.random.default_rng([77, label == "tuning", KINDS.index(kind), index])
    step = 60 / rng.uniform(85, 140) / (4 if kind == "sixteenths" else 2)
    part, at = [], 0.5
    for bar in range(4 if kind != "sixteenths" else 3):
        chord = CHORDS[rng.integers(len(CHORDS))]
        slot, slots = 0, 16 if kind == "sixteenths" else 8
        while slot < slots:
            hold = 1 if kind in ("picked", "sixteenths") else int(rng.choice([1, 1, 2, 3]))
            hold = min(hold, slots - slot)
            if kind == "strummed": notes = chord
            elif kind == "picked": notes = [chord[rng.integers(len(chord))]]
            elif kind == "bass": notes = [chord[0] - 12 + int(rng.choice([0, 0, 0, 7, 12]))]
            else: notes = [chord[0], chord[0] + 7, chord[0] + 12]
            if rng.random() > (0.08 if slot else 0):
                part.append((at, notes, hold, kind == "sixteenths" and rng.random() < 0.7, kind == "strummed" and slot % 2 == 1))
            at += hold * step; slot += hold
    # A slow drift, and a player's own scatter on top.
    n, clock = len(part), np.array([p[0] for p in part])
    a = clock + rng.normal(0, 0.006, n)
    drift = np.interp(clock, np.linspace(0, clock[-1], 6), rng.normal(0, 0.025, 6))
    b = clock + drift + rng.normal(0, 0.012, n)
    dropped = rng.random(n) < 0.03
    dropped[0] = False
    length = at + 0.6
    x = play(rng, part, list(a), length, kind)
    y = play(rng, part, [None if d else t for t, d in zip(b, dropped)], length, kind)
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
