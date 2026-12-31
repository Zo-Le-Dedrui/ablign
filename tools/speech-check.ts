/**
 * Where do the phonemes land, on speech, across many takes?
 *
 * The other benches each score one or two draws of buzzes and noise bursts, and
 * score them with an onset detector that bottoms out around 6 ms. That is few
 * enough takes to tune to by accident. This one synthesises phrases with
 * `flite`, whose voices are modelled on real speakers and which prints the time
 * of every phoneme it says. So the right answer is known at every phoneme
 * boundary, and the map can be scored directly rather than through a detector.
 *
 * Each take is built from word groups said separately, at their own pace and
 * with their own offset, so the drift between guide and double is uneven.
 *
 *   npx tsx tools/speech-check.ts            tuning takes and held-out takes
 *   npx tsx tools/speech-check.ts --takes 24 more of each
 *   npx tsx tools/speech-check.ts --sung dir sung takes made by sing-takes.py
 *   npx tsx tools/speech-check.ts --map      the curve only, much faster
 *
 * Needs `flite` on the PATH (`apt install flite`); skips itself without it.
 */
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import {
  matchAgainst,
  prepareGuide,
  PRESETS,
  type AlignSettings,
} from "../src/align.js";
import { warpChannels } from "../src/audio/wsola.js";
import { decodeAudioFile, toMono, type DecodedAudio } from "../src/audio/codec.js";

const SAMPLE_RATE = 44100;

const option = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1]! : fallback;
};
const TAKES = Number(option("takes", "12"));
/** A folder made by `sing-takes.py`: sung takes instead of spoken ones. */
const SUNG = option("sung", "");
/** Score the curve and skip the stretch, which is most of the time. */
const MAP_ONLY = process.argv.includes("--map");

try {
  execFileSync("flite", ["-lv"], { stdio: "ignore" });
} catch {
  console.log("speech-check skipped: flite is not installed");
  process.exit(0);
}

/** Tuned against. */
const TUNING = [
  "hold me closer now|until the morning|we were running wild|under silver skies",
  "tell me what you need|tell me what you want|I will be right here|waiting for the sun",
  "summer nights are gone|falling like the rain|baby don't you cry|baby don't you go",
  "she said it's over|I said it's fine|so we kept dancing|to the same old song",
];
/** Never tuned against: only read to see whether a gain is real. */
const HELD_OUT = [
  "take the long way home|past the city lights|every single day|feels like yesterday",
  "I can hear you calling|from across the sea|bring it back to me|bring it back tonight",
  "nothing left to lose|nothing left to say|just a broken heart|beating in the dark",
  "keep your eyes on me|watch the fire burn|if we fall apart|let us fall in love",
];

interface Phone {
  name: string;
  from: number;
  to: number;
}
interface Spoken {
  samples: Float32Array;
  phones: Phone[];
}

const cacheDir = path.join(os.tmpdir(), "ablign-speech");
fs.mkdirSync(cacheDir, { recursive: true });

/** One word group, trimmed to its speech, resampled to 44.1 kHz. */
function speak(text: string, voice: string, pace: number, pitch: number): Spoken {
  const key = `${voice}-${pace.toFixed(3)}-${pitch.toFixed(0)}-${text.replace(/\W+/g, "_")}`;
  const wav = path.join(cacheDir, `${key}.wav`);
  const txt = path.join(cacheDir, `${key}.txt`);
  if (!fs.existsSync(txt)) {
    const printed = execFileSync("flite", [
      "-voice", voice, "-psdur",
      "--setf", `duration_stretch=${pace.toFixed(3)}`,
      "--setf", `int_f0_target_mean=${pitch.toFixed(0)}`,
      "-t", text, "-o", wav,
    ]).toString();
    fs.writeFileSync(txt, printed);
  }

  const phones: Phone[] = [];
  let clock = 0;
  for (const item of fs.readFileSync(txt, "utf8").trim().split(/\s+/)) {
    const colon = item.lastIndexOf(":");
    const to = Number(item.slice(colon + 1));
    phones.push({ name: item.slice(0, colon), from: clock, to });
    clock = to;
  }
  while (phones[0]!.name === "pau") phones.shift();
  while (phones[phones.length - 1]!.name === "pau") phones.pop();
  const start = phones[0]!.from;
  const seconds = phones[phones.length - 1]!.to - start;

  const audio = decodeAudioFile(new Uint8Array(fs.readFileSync(wav)));
  const source = audio.channels[0]!;
  const samples = new Float32Array(Math.round(seconds * SAMPLE_RATE));
  const ratio = audio.sampleRate / SAMPLE_RATE;
  // Windowed sinc, so resampling does not leave images above 8 kHz.
  for (let i = 0; i < samples.length; i++) {
    const at = start * audio.sampleRate + i * ratio;
    const base = Math.floor(at);
    let sum = 0;
    for (let k = base - 7; k <= base + 8; k++) {
      const x = at - k;
      const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      sum += (source[k] ?? 0) * sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / 8));
    }
    const edge = Math.min(1, i / 88, (samples.length - 1 - i) / 88);
    samples[i] = sum * edge;
  }
  return {
    samples,
    phones: phones.map((p) => ({ name: p.name, from: p.from - start, to: p.to - start })),
  };
}

function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Phoneme starts and final end paired between two sayings of the same words. */
function pairBoundaries(a: Phone[], b: Phone[]): [number, number][] {
  // Longest common subsequence: the voices occasionally pick another vowel.
  const n = a.length;
  const m = b.length;
  const best = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      best[i]![j] =
        a[i]!.name === b[j]!.name
          ? best[i + 1]![j + 1]! + 1
          : Math.max(best[i + 1]![j]!, best[i]![j + 1]!);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[i]!.name === b[j]!.name) pairs.push([a[i++]!.from, b[j++]!.from]);
    else if (best[i + 1]![j]! >= best[i]![j + 1]!) i++;
    else j++;
  }
  return pairs;
}

type Kind = "same singer" | "other singer" | "words missing" | "already tight" | "noisy, wide";
const KINDS: Kind[] = ["same singer", "other singer", "words missing", "already tight", "noisy, wide"];

/** Mean error at the phoneme boundaries, as heard, that each kind may reach, ms. */
const LIMITS: Record<Kind, number> = {
  "same singer": 5,
  "other singer": 20,
  "words missing": 5,
  "already tight": 4,
  "noisy, wide": 5,
};

interface Take {
  guide: DecodedAudio;
  dub: DecodedAudio;
  /** Guide time, matching double time, seconds. */
  truth: [number, number][];
}

function buildTake(kind: Kind, text: string, seed: number): Take {
  const random = randomFrom(seed * 7919 + KINDS.indexOf(kind) * 104729);
  const spread = (width: number) => (random() * 2 - 1) * width;
  const pitches: Record<string, number> = { rms: 105, slt: 185, awb: 130 };
  const voices = Object.keys(pitches);
  const guideVoice = voices[Math.floor(random() * 3)]!;
  const dubVoice =
    kind === "other singer"
      ? voices.filter((v) => v !== guideVoice)[Math.floor(random() * 2)]!
      : guideVoice;

  const groups = text.split("|");
  const guidePace = 1.35 + spread(0.2);
  const guideSaid = groups.map((g) => speak(g, guideVoice, guidePace + spread(0.08), pitches[guideVoice]!));
  const looseness = kind === "already tight" ? 0.012 : kind === "noisy, wide" ? 0.11 : 0.06;
  const missing = kind === "words missing" ? 1 + Math.floor(random() * 2) : -1;

  const starts: number[] = [];
  let clock = 0.4;
  for (const said of guideSaid) {
    starts.push(clock);
    clock += said.samples.length / SAMPLE_RATE + 0.12 + random() * 0.35;
  }
  const length = Math.round((clock + 0.3) * SAMPLE_RATE);
  const guide = new Float32Array(length);
  const dub = new Float32Array(length);
  const truth: [number, number][] = [];

  groups.forEach((group, index) => {
    const lead = guideSaid[index]!;
    const at = starts[index]!;
    const from = Math.round(at * SAMPLE_RATE);
    for (let i = 0; i < lead.samples.length; i++) guide[from + i] = lead.samples[i]!;
    if (index === missing) return;

    // Said at the lead's length give or take, then set down off its mark.
    const leadSeconds = lead.samples.length / SAMPLE_RATE;
    const pitch = pitches[dubVoice]! * (1 + spread(0.05));
    const probe = speak(group, dubVoice, 1.35, pitches[dubVoice]!).samples.length / SAMPLE_RATE;
    const tightness = kind === "already tight" ? 0.01 : 0.08;
    const pace = ((1.35 * leadSeconds) / probe) * (1 + spread(tightness));
    const said = speak(group, dubVoice, pace, pitch);
    const offset =
      (leadSeconds - said.samples.length / SAMPLE_RATE) / 2 + spread(looseness);
    const place = Math.round((at + offset) * SAMPLE_RATE);
    const gain = 10 ** (spread(4) / 20);
    for (let i = 0; i < said.samples.length; i++) {
      const to = place + i;
      if (to >= 0 && to < length) dub[to] = dub[to]! + said.samples[i]! * gain;
    }
    for (const [g, d] of pairBoundaries(lead.phones, said.phones)) {
      truth.push([at + g, place / SAMPLE_RATE + d]);
    }
  });

  // Another microphone: a tilt, a different level, and each its own hiss.
  const tilt = spread(0.35);
  let held = 0;
  for (let i = 0; i < length; i++) {
    const x = dub[i]!;
    dub[i] = x + tilt * held;
    held = x;
  }
  const hiss = kind === "noisy, wide" ? 0.004 : 0.0004;
  for (let i = 0; i < length; i++) {
    guide[i] = guide[i]! + (random() - 0.5) * hiss;
    dub[i] = dub[i]! + (random() - 0.5) * hiss;
  }
  const wrap = (c: Float32Array): DecodedAudio => ({ sampleRate: SAMPLE_RATE, channels: [c], length });
  return { guide: wrap(guide), dub: wrap(dub), truth };
}

interface Score {
  before: number[];
  /** Map against truth at each phoneme boundary, ms. */
  map: number[];
  /** What the listener gets: the map plus wherever the stretch really read, ms. */
  heard: number[];
  /**
   * Map against truth halfway through each phoneme, ms. Nobody hears a held
   * vowel being out of place there, but they hear it being stretched and
   * squeezed on the way, which is what a large number here means.
   */
  held: number[];
}

async function score(take: Take, settings: AlignSettings): Promise<Score> {
  const result = await matchAgainst(prepareGuide(take.guide, settings), take.dub, settings);

  // Push a ramp through the same grains: its value in the output *is* the
  // position each output sample was read from.
  let read: Float32Array | undefined;
  if (!MAP_ONLY) {
    const ramp = new Float32Array(take.dub.length);
    for (let i = 0; i < ramp.length; i++) ramp[i] = i / 1024;
    [read] = await warpChannels([ramp], toMono(take.dub), {
      sampleRate: SAMPLE_RATE,
      inputAt: result.inputAt,
      ...(result.locked ? { locked: result.locked } : {}),
      outputLength: take.guide.length,
    });
  }

  const out: Score = { before: [], map: [], heard: [], held: [] };
  for (const [g, d] of take.truth) {
    const at = Math.round(g * SAMPLE_RATE);
    out.before.push(Math.abs(d - g) * 1000);
    out.map.push(Math.abs(result.inputAt(at) / SAMPLE_RATE - d) * 1000);
    out.heard.push(Math.abs((read ? read[at]! * 1024 : result.inputAt(at)) / SAMPLE_RATE - d) * 1000);
  }
  take.truth.forEach(([g, d], i) => {
    const next = take.truth[i + 1];
    if (!next || next[0] - g > 1.2) return;
    const middle = result.inputAt(((g + next[0]) / 2) * SAMPLE_RATE) / SAMPLE_RATE;
    out.held.push(Math.abs(middle - (d + next[1]) / 2) * 1000);
  });
  return out;
}

const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / Math.max(1, v.length);
const at = (v: number[], q: number) => [...v].sort((a, b) => a - b)[Math.floor(q * (v.length - 1))]!;
const over = (v: number[], ms: number) => (100 * v.filter((x) => x > ms).length) / v.length;

const overrides = JSON.parse(option("settings", "{}")) as Partial<AlignSettings>;
const settings = {
  ...PRESETS[option("material", "voice") as AlignSettings["material"]],
  ...overrides,
};
const SETS: [string, string[], number][] = [
  ["tuning", TUNING, 0],
  ["held out", HELD_OUT, 5000],
];

interface SungTake {
  set: string;
  kind: string;
  name: string;
  truth: [number, number][];
}
const sung: SungTake[] = SUNG
  ? (JSON.parse(fs.readFileSync(path.join(SUNG, "takes.json"), "utf8")) as SungTake[])
  : [];
const kinds: string[] = SUNG ? [...new Set(sung.map((t) => t.kind))] : KINDS;

function* takesOf(set: number, kind: string): Generator<Take> {
  const [label, texts, base] = SETS[set]!;
  if (!SUNG) {
    for (let i = 0; i < TAKES; i++) yield buildTake(kind as Kind, texts[i % texts.length]!, base + i);
    return;
  }
  const load = (name: string) =>
    decodeAudioFile(new Uint8Array(fs.readFileSync(path.join(SUNG, `${name}.wav`))));
  for (const t of sung.filter((t) => t.set === label && t.kind === kind).slice(0, TAKES)) {
    yield { guide: load(`${t.name}_guide`), dub: load(`${t.name}_dub`), truth: t.truth };
  }
}

async function scoreKind(set: number, kind: string): Promise<Score> {
  const total: Score = { before: [], map: [], heard: [], held: [] };
  for (const take of takesOf(set, kind)) {
    const s = await score(take, settings);
    total.before.push(...s.before);
    total.map.push(...s.map);
    total.heard.push(...s.heard);
    total.held.push(...s.held);
  }
  return total;
}

// One process per kind of take, no more at once than there are cores.
const worker = option("worker", "");
if (worker) {
  const [set, kind] = worker.split(":").map(Number);
  fs.writeSync(1, JSON.stringify(await scoreKind(set!, kinds[kind!]!)));
  process.exit(0);
}

const jobs = SETS.flatMap((_, set) => kinds.map((_, kind) => `${set}:${kind}`));
const scores = new Map<string, Score>();
const queue = [...jobs];
await Promise.all(
  Array.from({ length: Math.min(jobs.length, os.availableParallelism()) }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [...process.execArgv, ...process.argv.slice(1), "--worker", job],
        { maxBuffer: 1 << 26 },
      );
      scores.set(job, JSON.parse(stdout) as Score);
    }
  }),
);

let failed = false;
SETS.forEach(([label], set) => {
  console.log(`\n  ${label.padEnd(16)} before     map    heard   median     p95   >30 ms  >60 ms    held`);
  const f = (x: number) => x.toFixed(1).padStart(8);
  kinds.forEach((kind, k) => {
    const { before, map, heard, held } = scores.get(`${set}:${k}`)!;
    console.log(
      `  ${kind.padEnd(15)}${f(mean(before))}${f(mean(map))}${f(mean(heard))} ${f(at(heard, 0.5))}${f(at(heard, 0.95))} ${f(over(heard, 30))}${f(over(heard, 60))}${f(mean(held))}`,
    );
    const limit = SUNG ? Infinity : LIMITS[kind as Kind];
    if (mean(heard) > limit) {
      console.log(`  FAIL ${kind}: ${mean(heard).toFixed(1)} ms, limit ${limit}`);
      failed = true;
    }
  });
});
if (failed) {
  console.error("\nspeech check failed");
  process.exit(1);
}
console.log("\nspeech ok");
