/**
 * Does the built extension do a whole run?
 *
 * `activate-check` stops at the menu entry. This clicks it: a stand-in for Live
 * holds two tracks, answers the settings dialog, hands back rendered audio and
 * takes the result, so everything between the click and the placed clip runs in
 * the bundle that ships.
 *
 *   npx tsx tools/host-check.ts              as voices
 *   npx tsx tools/host-check.ts instrument   as instruments
 *   npx tsx tools/host-check.ts drums        as drums
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { decodeAudioFile, encodeWavFloat32 } from "../src/audio/codec.js";

const material = process.argv[2] ?? "voice";
const RATE = 44100;
const SECONDS = 6;
const LATE = 0.06;
const TEMPO = 120;
const beats = (SECONDS * TEMPO) / 60;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ablign-host-"));

/** Seven syllables with an attack each, `late` seconds behind. */
function take(name: string, late: number): string {
  const signal = new Float32Array(RATE * SECONDS);
  for (let s = 0; s < 7; s++) {
    const from = Math.round((0.5 + s * 0.7 + late) * RATE);
    const count = Math.round(0.4 * RATE);
    for (let i = 0; i < count; i++) {
      const shape = Math.min(1, i / 400) * Math.min(1, (count - i) / 3000);
      let value = 0;
      for (let h = 1; h < 20; h++) {
        const formant = Math.exp(-(((h * 170 - 500 - s * 130) / 400) ** 2));
        value += formant * Math.sin((2 * Math.PI * 170 * h * i) / RATE);
      }
      signal[from + i] = 0.2 * shape * value;
    }
  }
  // A room is never silent, and the matcher reads spectra on a log scale: with
  // nothing at all under the voice it would be comparing rounding errors.
  let state = late > 0 ? 7 : 3;
  for (let i = 0; i < signal.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    signal[i] = signal[i]! + (state / 4294967296 - 0.5) * 6e-4;
  }
  const file = path.join(folder, name);
  fs.writeFileSync(file, encodeWavFloat32([signal, signal.slice()], RATE));
  return file;
}

interface Clip { name: string; startTime: number; duration: number; filePath: string }
interface Track { name: string; mute: boolean; clips: Clip[]; lanes: Clip[][] }
const files = [take("lead.wav", 0), take("double.wav", LATE)];
// Live keeps the project's samples out of an extension's reach. 1.5.0 read them
// anyway, which worked here and nowhere else, so here they do not exist at all.
const samples = ["lead", "double"].map((name) => path.join(folder, "off-limits", `${name}.wav`));
let renders = 0;
const tracks: Track[] = ["Lead", "Double"].map((name, i) => ({
  name,
  mute: false,
  lanes: [],
  clips: [{ name, startTime: 0, duration: beats, filePath: samples[i]! }],
}));

type Handle = { id: bigint };
const objects = new Map<bigint, { type: string; value: unknown }>();
const handles = new Map<unknown, Handle>();
const handleOf = (type: string, value: unknown): Handle => {
  let handle = handles.get(value);
  if (!handle) {
    handle = { id: BigInt(objects.size + 1) };
    handles.set(value, handle);
    objects.set(handle.id, { type, value });
  }
  return handle;
};
const of = <T>(handle: Handle): T => objects.get(handle.id)!.value as T;

const parents: Record<string, string[]> = { AudioTrack: ["Track"], AudioClip: ["Clip"] };
const unexpected = new Set<string>();
const module = (known: Record<string, unknown>): unknown =>
  new Proxy(known, {
    get(target, key) {
      if (key in target) return target[key as string];
      return () => void unexpected.add(String(key));
    },
  });

const problems: string[] = [];
const messages: string[] = [];
let pictures = 0;
let answered = false;
let command: ((selection: unknown) => void) | undefined;
let finish: () => void;
const finished = new Promise<void>((resolve) => (finish = resolve));

const addClip = (into: Clip[], clip: Clip, done: (h: Handle) => void) => {
  const kept = { ...clip, name: "" };
  into.push(kept);
  done(handleOf("AudioClip", kept));
};

const host = {
  commands: module({
    registerCommand: (_: string, run: (selection: unknown) => void) => (command = run),
  }),
  ui: module({
    registerContextMenuAction: () => undefined,
    showModalDialog: (url: string, _w: number, _h: number, done: (s: string) => void) => {
      const page = decodeURIComponent(url);
      if (page.includes('"mode":"message"')) {
        messages.push(/"message":"([^"]*)"/.exec(page)?.[1] ?? "?");
        done('{"apply":false}');
        finish();
      } else {
        answered = true;
        const waves = /"waves":\[([^\]]*)\]/.exec(page)?.[1] ?? "";
        pictures = waves.split(",").filter((w) => w.length > 1000 && /[^"A]/.test(w)).length;
        const preset = material !== "voice" ? { maxShiftMs: 80, holdPercent: 50 } : {};
        const answer = { apply: true, guide: 0, dubs: [1], destination: "replace", material };
        done(JSON.stringify({ ...answer, ...preset }));
      }
    },
    showProgressDialog: (_: unknown, ready: (d: unknown) => void) =>
      ready({
        update: (_: unknown, done: () => void) => done(),
        close: (done: () => void) => {
          done();
          // The first progress dialog only reads the takes.
          if (answered) setTimeout(finish, 50);
        },
      }),
  }),
  environment: module({ tempDirectory: folder, storageDirectory: folder, language: "EN" }),
  resources: module({
    renderPreFxAudio: (h: Handle, _: unknown, done: (f: string) => void) =>
      (renders++, done(files[tracks.indexOf(of<Track>(h))]!)),
    importIntoProject: (file: string, done: (f: string) => void) => {
      const to = path.join(folder, "imported.wav");
      fs.copyFileSync(file, to);
      done(to);
    },
  }),
  dataModel: module({
    withinTransaction: <T>(run: () => T): T => run(),
    getRoot: () => handleOf("Application", "root"),
    rootGetSong: () => handleOf("Song", "song"),
    getObjectIsOfClass: (h: Handle, name: string) => {
      const type = objects.get(h.id)!.type;
      return type === name || (parents[type]?.includes(name) ?? false);
    },
    getObjectCanonicalParent: () => null,
    songGetTracks: () => tracks.map((t) => handleOf("AudioTrack", t)),
    songGetTempo: () => TEMPO,
    trackGetName: (h: Handle) => of<Track>(h).name,
    trackGetMute: (h: Handle) => of<Track>(h).mute,
    trackSetMute: (h: Handle, on: boolean) => (of<Track>(h).mute = on),
    trackGetGroupTrack: () => null,
    trackGetArrangementClips: (h: Handle) =>
      of<Track>(h).clips.map((c) => handleOf("AudioClip", c)),
    trackGetTakeLanes: (h: Handle) => of<Track>(h).lanes.map((l) => handleOf("TakeLane", l)),
    takelaneGetClips: (h: Handle) => of<Clip[]>(h).map((c) => handleOf("AudioClip", c)),
    // As Live usually does: what a clear displaces lands on a take lane.
    trackClearClipsInRange: (h: Handle, _f: number, _t: number, done: () => void) => {
      const track = of<Track>(h);
      track.lanes.push(track.clips.splice(0));
      done();
    },
    trackCreateAudioClip: (h: Handle, clip: Clip, done: (h: Handle) => void) =>
      addClip(of<Track>(h).clips, clip, done),
    clipGetName: (h: Handle) => of<Clip>(h).name,
    clipSetName: (h: Handle, name: string) => (of<Clip>(h).name = name),
    clipGetStartTime: (h: Handle) => of<Clip>(h).startTime,
    clipGetEndTime: (h: Handle) => of<Clip>(h).startTime + of<Clip>(h).duration,
    clipGetStartMarker: () => 0,
    clipGetEndMarker: () => beats,
    clipGetMuted: () => false,
    audioclipGetFilePath: (h: Handle) => of<Clip>(h).filePath,
    audioclipGetWarping: () => false,
  }),
};

const check = (name: string, ok: boolean, detail: string) => {
  if (!ok) problems.push(name);
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name} — ${detail}`);
};

const { activate } = createRequire(import.meta.url)(path.resolve("dist", "extension.js")) as {
  activate: (activation: unknown) => void;
};
activate({ hostApiVersion: "1.0.0", initializeExtensionHost: () => host });
command!({
  time_selection_start: 0,
  time_selection_end: beats,
  selected_lanes: tracks.map((t) => handleOf("AudioTrack", t)),
});
await Promise.race([
  finished,
  new Promise((_, no) => setTimeout(() => no(new Error("the run never finished")), 60_000)),
]).catch((error: Error) => problems.push(error.message));

console.log();
check("nothing was reported as wrong", messages.length === 0, messages.join("; ") || "no message");
check("only known host calls", unexpected.size === 0, [...unexpected].join(", ") || "none missing");
check("both takes are drawn", pictures === 2, `${pictures} waveform(s) in the dialog`);
check("each take is rendered once", renders === 2, `${renders} render(s) for two takes`);
check("mutes are given back", tracks.every((t) => !t.mute), "both tracks audible");
const placed = tracks[1]!.clips[0];
check("the take is placed", placed?.name === "Double (Ablign)", placed?.name ?? "no clip");
check("the original is kept", tracks[1]!.lanes[0]?.[0]?.name === "Double", "on a take lane");
check("the lead is untouched", tracks[0]!.clips[0]!.filePath === samples[0], tracks[0]!.clips[0]!.name);

if (placed) {
  const starts = (file: string): number[] => {
    const audio = decodeAudioFile(new Uint8Array(fs.readFileSync(file)));
    const x = audio.channels[0]!;
    const out: number[] = [];
    let quiet = RATE;
    for (let i = 0; i < x.length; i++) {
      if (Math.abs(x[i]!) > 0.05) {
        if (quiet > RATE * 0.1) out.push(i / RATE);
        quiet = 0;
      } else quiet++;
    }
    return out;
  };
  const want = starts(files[0]!);
  const got = starts(placed.filePath);
  const worst = Math.max(...want.map((t, i) => Math.abs(t - (got[i] ?? Infinity)) * 1000));
  check("syllables land on the lead", want.length === 7 && worst < 10, `${LATE * 1000} ms late -> ${worst.toFixed(1)} ms at worst`);
}
fs.rmSync(folder, { recursive: true, force: true });

console.log(problems.length ? `\n${problems.length} problem(s): ${problems.join("; ")}\n` : "\nA whole run works.\n");
process.exit(problems.length ? 1 : 0);
