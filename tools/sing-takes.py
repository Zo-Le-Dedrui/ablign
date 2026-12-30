"""Sung takes with a known right answer, for `speech-check.ts --sung <folder>`.

flite says the words, WORLD (pyworld) takes the voice apart, and it is put back
together singing: vowels held for the length of a note, on a melody, with
vibrato, breath and scoops that differ between the two takes. Every phoneme's
place is chosen here, so it is known exactly.

    pip install numpy scipy pyworld     and flite on the PATH
    python tools/sing-takes.py <folder> [takes per kind]
"""
import json, os, re, subprocess, sys, tempfile
from concurrent.futures import ProcessPoolExecutor
import numpy as np, pyworld as pw
from scipy.io import wavfile
from scipy.signal import resample_poly

FS, OUT, HOP = 16000, 44100, 0.005
VOWELS = {"aa","ae","ah","ao","aw","ax","axr","ay","eh","er","ey","ih","iy","ow","oy","uh","uw"}
SETS = {
    "tuning": ["hold me closer now|until the morning|we were running wild|under silver skies",
               "tell me what you need|tell me what you want|I will be right here|waiting for the sun",
               "summer nights are gone|falling like the rain|baby don't you cry|baby don't you go",
               "she said it's over|I said it's fine|so we kept dancing|to the same old song"],
    "held out": ["take the long way home|past the city lights|every single day|feels like yesterday",
                 "I can hear you calling|from across the sea|bring it back to me|bring it back tonight",
                 "nothing left to lose|nothing left to say|just a broken heart|beating in the dark",
                 "keep your eyes on me|watch the fire burn|if we fall apart|let us fall in love"],
}
KINDS = ["double", "harmony", "other singer", "other, harmony", "words missing"]
VOICES = {"rms": 110.0, "slt": 220.0, "awb": 146.8}
SCALE = [0, 2, 4, 5, 7, 9, 11, 12]


def analyse(text, voice):
    with tempfile.TemporaryDirectory() as d:
        wav = os.path.join(d, "a.wav")
        said = subprocess.check_output(["flite", "-voice", voice, "-psdur", "-t", text, "-o", wav]).decode()
        _, x = wavfile.read(wav)
    x = x.astype(np.float64) / 32768
    phones, clock = [], 0.0
    for item in said.split():
        name, to = item.rsplit(":", 1)
        phones.append((name, clock, float(to)))
        clock = float(to)
    f0, t = pw.harvest(x, FS, frame_period=HOP * 1000)
    return [p for p in phones if p[0] != "pau"], f0, pw.cheaptrick(x, f0, t, FS), pw.d4c(x, f0, t, FS)


def sing(rng, parts, voice, durations, starts, notes, length, transpose, rough):
    """Frames laid out on the take's own timeline, then synthesised once."""
    n = int(length / HOP)
    bins = parts[0][2].shape[1]
    f0, sp, ap = np.zeros(n), np.full((n, bins), 1e-12), np.ones((n, bins))
    axis = np.linspace(0, 1, bins)
    rate, depth = rng.uniform(4.8, 6.3), rng.uniform(0.1, 0.5)
    breath = rng.uniform(0.9, 1.3)
    for (phones, src_f0, src_sp, src_ap), lengths, start, tune in zip(parts, durations, starts, notes):
        clock, note = start, -1
        for (name, a, b), size in zip(phones, lengths):
            if name in VOWELS: note += 1
            pitch = tune[max(0, min(note, len(tune) - 1))] + transpose
            # Each take says each phoneme a little differently.
            colour = sum(rng.normal(0, rough / k) * np.cos(np.pi * k * axis + rng.uniform(0, 6)) for k in (1, 2, 3))
            for k in range(int(np.ceil(clock / HOP)), int(np.ceil((clock + size) / HOP))):
                if not 0 <= k < n: continue
                into = (k * HOP - clock) / size
                at = min(len(src_f0) - 1, (a + into * (b - a)) / HOP)
                lo = int(at); hi = min(lo + 1, len(src_f0) - 1); w = at - lo
                sp[k] = ((1 - w) * src_sp[lo] + w * src_sp[hi]) * 10 ** (colour / 10)
                ap[k] = np.clip(((1 - w) * src_ap[lo] + w * src_ap[hi]) ** (1 / breath), 0, 1)
                if src_f0[lo] > 0 or name in VOWELS:
                    inside = k * HOP - clock
                    wobble = depth * min(1, inside / 0.3) * np.sin(2 * np.pi * rate * inside) if name in VOWELS else 0
                    f0[k] = VOICES[voice] * 2 ** ((pitch + wobble) / 12)
            clock += size
    # Glide between notes, inside voiced stretches only.
    voiced = f0 > 0
    logf = np.where(voiced, np.log(np.maximum(f0, 1)), 0)
    kernel = np.hanning(int(rng.uniform(9, 19)))
    glide = np.convolve(logf, kernel, "same") / np.maximum(np.convolve(voiced * 1.0, kernel, "same"), 1e-9)
    f0 = np.where(voiced, np.exp(glide) * 2 ** (rng.normal(0, 0.15) / 12), 0)
    y = pw.synthesize(f0, np.ascontiguousarray(sp), np.ascontiguousarray(ap), FS, HOP * 1000)
    y = resample_poly(y, 441, 160)
    y = y[: int(length * OUT)]
    return y / (np.abs(y).max() + 1e-9) * 0.6 * 10 ** (rng.uniform(-6, 0) / 20)


def build(job):
    folder, label, kind, index = job
    rng = np.random.default_rng([list(SETS).index(label), KINDS.index(kind), index])
    groups = SETS[label][index % 4].split("|")
    lead = list(VOICES)[rng.integers(3)]
    other = [v for v in VOICES if v != lead][rng.integers(2)] if "other" in kind else lead
    a = [analyse(g, lead) for g in groups]
    b = a if other == lead else [analyse(g, other) for g in groups]
    notes, long_a, long_b, start_a, start_b, truth = [], [], [], [], [], []
    clock, missing = 0.5, rng.integers(1, 3) if kind == "words missing" else -1
    for g, (pa, pb) in enumerate(zip(a, b)):
        def held(phones, vowels):
            v = iter(vowels)
            return np.array([next(v) if p[0] in VOWELS else min(0.16, (p[2] - p[1]) * rng.uniform(1, 1.3)) for p in phones])
        count = max(sum(p[0] in VOWELS for p in x[0]) for x in (pa, pb))
        beats = rng.choice([0.16, 0.25, 0.4, 0.7], count, p=[0.3, 0.35, 0.25, 0.1])
        notes.append([SCALE[i] for i in np.clip(np.cumsum(rng.integers(-2, 3, count)) + 3, 0, 7)])
        la = held(pa[0], beats)
        lb = held(pb[0], beats * np.exp(rng.normal(0, 0.12, count)))
        if other == lead: lb = np.where([p[0] in VOWELS for p in pb[0]], lb, la * np.exp(rng.normal(0, 0.15, len(la))))
        lb *= (la.sum() / lb.sum()) * np.exp(rng.normal(0, 0.03))
        sa, sb = clock, clock + (la.sum() - lb.sum()) / 2 + rng.uniform(-0.06, 0.06)
        long_a.append(la); long_b.append(lb); start_a.append(sa); start_b.append(sb)
        clock += la.sum() + rng.uniform(0.1, 0.5)
        if g == missing: continue
        ta, tb = sa + np.r_[0, np.cumsum(la)], sb + np.r_[0, np.cumsum(lb)]
        na, nb = [p[0] for p in pa[0]], [p[0] for p in pb[0]]
        if na == nb:
            truth += [[float(x), float(y)] for x, y in zip(ta, tb)][:-1]
        else:
            import difflib
            for m in difflib.SequenceMatcher(None, na, nb, False).get_matching_blocks():
                truth += [[float(ta[m.a + i]), float(tb[m.b + i])] for i in range(m.size)]
    length = clock + 0.4
    x = sing(rng, a, lead, long_a, start_a, notes, length, 0, 1.0)
    keep = [g for g in range(len(groups)) if g != missing]
    pick = lambda v: [v[g] for g in keep]
    y = sing(rng, pick(b), other, pick(long_b), pick(start_b), pick(notes), length, 4 if "harmony" in kind else 0, 2.0)
    room = rng.normal(0, 1, int(0.15 * OUT)) * np.exp(-np.arange(int(0.15 * OUT)) / (0.03 * OUT)) * 0.012
    room[0] = 1
    y = np.convolve(y, room)[: len(y)]
    size = min(len(x), len(y))
    name = f"{label.replace(' ', '-')}_{KINDS.index(kind)}_{index:02d}"
    for part, z in (("guide", x), ("dub", y)):
        z = z[:size] + rng.normal(0, 2e-4, size)
        wavfile.write(os.path.join(folder, f"{name}_{part}.wav"), OUT, z.astype(np.float32))
    return {"set": label, "kind": kind, "name": name, "truth": truth}


if __name__ == "__main__":
    folder, takes = sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 12
    os.makedirs(folder, exist_ok=True)
    jobs = [(folder, s, k, i) for s in SETS for k in KINDS for i in range(takes)]
    with ProcessPoolExecutor() as pool:
        out = list(pool.map(build, jobs))
    json.dump(out, open(os.path.join(folder, "takes.json"), "w"))
    print(len(out), "takes in", folder)
