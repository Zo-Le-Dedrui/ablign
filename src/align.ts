/**
 * The alignment pipeline, with Live kept out of it.
 *
 * Everything here is decoded audio in, decoded audio out, so the interesting
 * half of Ablign can be exercised from `tools/align-check.ts` without opening
 * a Live Set.
 */
import { toMono, type DecodedAudio } from "./audio/codec.js";
import {
  extractAlignmentFeatures,
  FEATURE_SIZE,
  FFT_SIZE,
  HOP,
  ONSET_SIZE,
  type FeatureTrack,
} from "./audio/features.js";
import { alignFeatureTracks, coarsen } from "./audio/dtw.js";
import { peakShiftFrames, shapeWarpCurve } from "./audio/curve.js";
import { adaptVoice } from "./audio/adapt.js";
import { fineEnvelope, refineMap } from "./audio/refine.js";
import { findHits, followHits } from "./audio/hits.js";
import { warpChannels } from "./audio/wsola.js";

/** What is being doubled. The two line up by different things. */
export type Material = "voice" | "instrument" | "drums";

export interface AlignSettings {
  /** Decides what the timing is read from; see `attackEvidence`. */
  material: Material;
  /** How much of the measured correction to apply, 0–100 %. */
  strength: number;
  /** Widest correction the alignment may use, in milliseconds. */
  maxShiftMs: number;
  /** How much the warp curve is averaged, in milliseconds. */
  smoothingMs: number;
  /**
   * Largest local time-stretch, in percent (30 = between 0.77x and 1.3x).
   * The matcher's own step pattern already caps the path slope at 2x, so 100
   * and above leave this limit inert — it only ever tightens, never loosens.
   */
  maxStretchPercent: number;
  /** Level below which a frame counts as silence, dBFS. */
  gateDb: number;
  /**
   * How strongly a take that is already in place resists being moved, 0–100.
   *
   * The matcher charges this for every change of pace, priced against what the
   * material itself costs. At 0 it decides purely on the features, which is the
   * most accurate reading when they have something to say — and the most
   * erratic when they do not. Raise it for takes that were tight to begin with:
   * there the features have no strong opinion, and without a preference the
   * path wanders.
   */
  holdPercent: number;
}

export const DEFAULT_SETTINGS: AlignSettings = {
  material: "voice",
  strength: 100,
  // 300 was a guess and too permissive: given that much room the matcher will
  // reach two syllables away and take the wrong one, which is the wrong-word
  // failure. Reported from a session as 300 wrong, 100 right. 200 measures
  // identical to 300 on every bench here and halves the room to go astray;
  // anything that genuinely needs more says CLIPPED in the log.
  maxShiftMs: 200,
  smoothingMs: 60,
  // The full range the matcher can ask for. Lowering it is cheap on a take by
  // the same singer (2.5 ms of error becomes 2.9 at 25) and expensive on one
  // that is far out, which then cannot be fully corrected.
  maxStretchPercent: 100,
  gateDb: -55,
  // Off by default: it measurably costs accuracy where the features are
  // informative (2.1 ms of mean lag becomes 5.4), and buys stability only where
  // they are not (43 ms of spurious drift on an already-tight take becomes 12).
  // That is a trade to make deliberately, not one to impose.
  holdPercent: 0,
};

/**
 * Where the dialog starts for guitars, basses, keys.
 *
 * A riff repeats: the next strum looks exactly like this one, and at a sixteenth
 * it is a little over 100 ms away. With the voice's 200 ms of room the matcher
 * slipped a whole note on fast parts, 25 ms of mean error against 6 here. Two
 * takes of a riff are rarely further apart than this anyway. Hold is on for the
 * same reason, repeated notes being the ambiguity it was made for.
 */
export const INSTRUMENT_SETTINGS: AlignSettings = {
  ...DEFAULT_SETTINGS,
  material: "instrument",
  maxShiftMs: 80,
  holdPercent: 50,
};

/** Same reasons as a riff, and hits closer together still. */
export const DRUM_SETTINGS: AlignSettings = { ...INSTRUMENT_SETTINGS, material: "drums" };

/** Where the dialog starts for each kind of take. */
export const PRESETS: Record<Material, AlignSettings> = {
  voice: DEFAULT_SETTINGS,
  instrument: INSTRUMENT_SETTINGS,
  drums: DRUM_SETTINGS,
};

export interface AlignHooks {
  onStage?: (text: string, fraction: number) => Promise<void>;
  shouldAbort?: () => boolean;
}

export interface AlignResult extends Match {
  channels: Float32Array[];
  sampleRate: number;
  /** Largest correction actually applied, in milliseconds. */
  peakShiftMs: number;
  /** Mean per-frame path cost, 0–2. Above ~0.5 the takes probably differ. */
  cost: number;
}

/**
 * The guide, analysed once. Several doubles get aligned to the same lead in a
 * pass, and re-deriving its features per double would be most of the cost for
 * none of the benefit.
 */
export interface PreparedGuide {
  /** The lead first, then any aligned doubles chained on after it. */
  features: FeatureTrack[];
  /** Fine envelope of the lead, for sub-frame refinement of the map. */
  envelope: Float32Array;
  /** Where the drums strike, in samples. Empty for anything else. */
  hits: number[];
  length: number;
  sampleRate: number;
}

export function prepareGuide(guide: DecodedAudio, settings: AlignSettings): PreparedGuide {
  if (guide.length < FFT_SIZE * 4) {
    throw new Error("Selection is too short to align — use at least half a second.");
  }
  const mono = toMono(guide);
  return {
    features: [extractAlignmentFeatures(mono, guide.sampleRate, settings.gateDb)],
    envelope: fineEnvelope(mono),
    hits: settings.material === "drums" ? findHits(mono, guide.sampleRate) : [],
    length: guide.length,
    sampleRate: guide.sampleRate,
  };
}

/**
 * Adds an already-aligned take to the references a later double will match
 * against.
 *
 * It sits on the guide's timeline now, so it can be compared frame for frame.
 * A backing part usually resembles the backing part beside it — same register,
 * same delivery — more closely than it resembles the lead, so having both to
 * choose from is most useful exactly where the lead alone is ambiguous.
 */
export function chainReference(
  guide: PreparedGuide,
  aligned: AlignResult,
  settings: AlignSettings,
): PreparedGuide {
  const mono =
    aligned.channels.length === 1
      ? aligned.channels[0]!
      : toMono({
          sampleRate: aligned.sampleRate,
          channels: aligned.channels,
          length: aligned.channels[0]!.length,
        });

  return {
    ...guide,
    features: [
      ...guide.features,
      extractAlignmentFeatures(mono, aligned.sampleRate, settings.gateDb),
    ],
  };
}

/** Where the double has to be read from, before any audio is touched. */
export interface Match {
  /** Output sample -> the double's sample to play there. */
  inputAt: (outputSample: number) => number;
  /** Where the double is copied as it is instead of being fitted; drums only. */
  locked?: (outputSample: number) => boolean;
  peakShiftMs: number;
  cost: number;
}

export async function matchAgainst(
  guide: PreparedGuide,
  dub: DecodedAudio,
  settings: AlignSettings,
  hooks: AlignHooks = {},
): Promise<Match> {
  if (guide.sampleRate !== dub.sampleRate) {
    throw new Error("The two renders have different sample rates.");
  }
  const sampleRate = guide.sampleRate;
  const instrument = settings.material !== "voice";
  if (dub.length < FFT_SIZE * 4) {
    throw new Error("Selection is too short to align — use at least half a second.");
  }

  await hooks.onStage?.("Analysing", 0);
  const dubMono = toMono(dub);
  const dubFeatures = extractAlignmentFeatures(dubMono, sampleRate, settings.gateDb);

  if (hooks.shouldAbort?.()) throw new Error("Cancelled.");

  await hooks.onStage?.("Matching", 0.15);
  const radius = Math.max(
    2,
    Math.round((settings.maxShiftMs / 1000) * sampleRate / HOP),
  );
  // 100 on the dial buys a price of 0.05 per pace change, which is where the
  // sweep stopped gaining stability and kept costing accuracy.
  const inertia = (Math.min(100, Math.max(0, settings.holdPercent)) / 100) * 0.05;

  // Coarse pass first, at a quarter of the resolution, to settle the global
  // structure where there is least local ambiguity to trip over. Its answer
  // then centres the fine pass's band, so the fine pass can be narrow.
  let coarsePath: Float32Array | undefined;
  if (dubFeatures.frameCount > COARSE_FACTOR * 8) {
    const coarse = await alignFeatureTracks(
      guide.features.map((track) => coarsen(track, COARSE_FACTOR)),
      coarsen(dubFeatures, COARSE_FACTOR),
      Math.max(2, Math.round(radius / COARSE_FACTOR)),
      inertia,
    );

    // Back up to fine frames, interpolating between coarse steps.
    const guideFrames = guide.features[0]!.frameCount;
    coarsePath = new Float32Array(guideFrames);
    for (let i = 0; i < guideFrames; i++) {
      const at = Math.min(coarse.map.length - 1, i / COARSE_FACTOR);
      const low = Math.floor(at);
      const high = Math.min(coarse.map.length - 1, low + 1);
      const blend = at - low;
      coarsePath[i] =
        (coarse.map[low]! + (coarse.map[high]! - coarse.map[low]!) * blend) * COARSE_FACTOR;
    }
  }

  const fineRadius = coarsePath ? Math.max(2, Math.round(radius / FINE_DIVISOR)) : radius;

  const first = await alignFeatureTracks(guide.features, dubFeatures, fineRadius, inertia, {
    onProgress: (fraction) => hooks.onStage?.("Matching", 0.15 + fraction * 0.35) ?? Promise.resolve(),
    ...(hooks.shouldAbort ? { shouldAbort: hooks.shouldAbort } : {}),
  }, coarsePath);

  // Now that it is roughly known which moment is which, learn what separates the
  // two voices and match again without it. The cost reported stays the first
  // pass's, because the mismatch warning is calibrated on unadapted voices.
  const cost = first.cost;
  let map = first.map;
  for (let pass = 0; pass < VOICE_PASSES; pass++) {
    if (hooks.shouldAbort?.()) throw new Error("Cancelled.");
    const adapted = adaptVoice(dubFeatures, guide.features[0]!, map);
    ({ map } = await alignFeatureTracks(
      guide.features,
      adapted,
      fineRadius,
      inertia,
      hooks.shouldAbort ? { shouldAbort: hooks.shouldAbort } : {},
      coarsePath,
    ));
  }

  // Audibility along the path: what the output plays at guide frame i is the
  // dub's material at map[i], so that is the loudness that counts.
  const audible = new Float32Array(map.length);
  for (let i = 0; i < map.length; i++) {
    const at = Math.min(dubFeatures.frameCount - 1, Math.max(0, Math.round(map[i]!)));
    audible[i] = dubFeatures.loudness[at]!;
  }

  // The matcher's map is quantised to its own frames; the audio underneath is
  // not. Reading the leftover few-millisecond lag off fine envelopes and
  // bending the map by it is what closes the last visible smear at full
  // strength.
  const refined = refineMap(map, guide.envelope, fineEnvelope(dubMono), audible, sampleRate);

  const drums = settings.material === "drums";
  const strength = Math.min(1, Math.max(0, settings.strength / 100));
  const maxRatio = 1 + Math.max(1, settings.maxStretchPercent) / 100;
  const curve = shapeWarpCurve(refined, {
    ...(instrument
      ? { evidence: attackEvidence(guide.features[0]!, dubFeatures, map), straight: true }
      : {
          resist: sibilantRuns(dubFeatures, refined),
          evidence: pathEvidence(guide.features[0]!, dubFeatures, map, audible),
        }),
    // For drums the strength is applied to the hits themselves, below.
    strength: drums ? 1 : strength,
    smoothingFrames: Math.max(
      0,
      Math.round((settings.smoothingMs / 1000) * sampleRate / HOP / 2),
    ),
    maxRatio,
  });

  // Feature frame k is centred half an analysis window in, on both sides, so
  // the two half-windows cancel — but spelling it out keeps the mapping honest
  // if either hop or window ever changes.
  const centre = FFT_SIZE / 2;
  const lastFrame = curve.length - 1;
  const inputAt = (outputSample: number): number => {
    const position = (outputSample - centre) / HOP;
    let frame: number;
    // Extrapolate past both ends rather than clamping. Clamping would flatten
    // the curve over the first and last half-window, and WSOLA — which only
    // ever asks for a smooth continuation of wherever it started — carries that
    // flat head along as a constant delay through the whole take.
    if (position <= 0) {
      frame = curve[0]! + position * (curve[1]! - curve[0]!);
    } else if (position >= lastFrame) {
      frame =
        curve[lastFrame]! +
        (position - lastFrame) * (curve[lastFrame]! - curve[lastFrame - 1]!);
    } else {
      const index = Math.floor(position);
      const a = curve[index]!;
      const b = curve[index + 1]!;
      frame = a + (b - a) * (position - index);
    }
    return frame * HOP + centre;
  };

  if (drums) {
    const followed = followHits(guide.hits, findHits(dubMono, sampleRate), inputAt, {
      sampleRate,
      strength,
      maxRatio,
    });
    if (followed) {
      const { peakShift, ...rest } = followed;
      return { ...rest, peakShiftMs: (peakShift * 1000) / sampleRate, cost };
    }
  }

  return {
    inputAt,
    peakShiftMs: (peakShiftFrames(curve) * HOP * 1000) / sampleRate,
    cost,
  };
}

export async function alignAgainst(
  guide: PreparedGuide,
  dub: DecodedAudio,
  settings: AlignSettings,
  hooks: AlignHooks = {},
): Promise<AlignResult> {
  const match = await matchAgainst(guide, dub, settings, hooks);

  await hooks.onStage?.("Stretching", 0.5);
  const channels = await warpChannels(dub.channels, toMono(dub), {
    sampleRate: guide.sampleRate,
    inputAt: match.inputAt,
    ...(match.locked ? { locked: match.locked } : {}),
    outputLength: guide.length,
    onProgress: (fraction) =>
      hooks.onStage?.("Stretching", 0.5 + fraction * 0.5) ?? Promise.resolve(),
    ...(hooks.shouldAbort ? { shouldAbort: hooks.shouldAbort } : {}),
  });

  return {
    channels,
    sampleRate: guide.sampleRate,
    ...match,
  };
}

/** How much coarser the first pass runs. */
const COARSE_FACTOR = 2;
/** How much narrower the fine band is once a coarse pass has centred it. */
const FINE_DIVISOR = 1;

/** Times the voices are compared and the match redone. A third changes nothing. */
const VOICE_PASSES = 2;

/** What a frame is worth where the sound is not changing at all. */
const STEADY_EVIDENCE = 0.02;
/** Frames either side over which change is measured, about 12 ms. */
const CHANGE_SPAN = 2;

/**
 * How far to believe the map at each guide frame.
 *
 * Every frame of a held vowel matches every other, so the path through one is
 * decided by noise: measured, it is within 3 ms at the attacks and 20 ms out in
 * the middle of the same syllables. Trusting both equally let the middles pull
 * the attacks off. A frame counts by how much the sound is changing there, in
 * both takes at once.
 */
function pathEvidence(
  guide: FeatureTrack,
  dub: FeatureTrack,
  map: Float32Array,
  audible: Float32Array,
): Float32Array {
  const inGuide = change(guide);
  const inDub = change(dub);
  const out = new Float32Array(map.length);
  for (let i = 0; i < map.length; i++) {
    const at = Math.min(dub.frameCount - 1, Math.max(0, Math.round(map[i]!)));
    const both = Math.sqrt(inGuide[i]! * inDub[at]!);
    out[i] = audible[i]! * (STEADY_EVIDENCE + (1 - STEADY_EVIDENCE) * both);
  }
  return out;
}

/** How fast the spectral shape is moving, 0 to 1 against the take's own fastest. */
function change(track: FeatureTrack): Float32Array {
  const n = track.frameCount;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - CHANGE_SPAN) * FEATURE_SIZE;
    const b = Math.min(n - 1, i + CHANGE_SPAN) * FEATURE_SIZE;
    let dot = 0;
    for (let k = 0; k < FEATURE_SIZE; k++) dot += track.data[a + k]! * track.data[b + k]!;
    out[i] = Math.max(0, 1 - dot);
  }
  const top = Float32Array.from(out).sort()[Math.floor(0.95 * (n - 1))]! || 1;
  for (let i = 0; i < n; i++) out[i] = Math.min(1, out[i]! / top);
  return out;
}

/** Share of a hard attack below which a rise is ringing or string noise. */
const ATTACK_FLOOR = 0.35;

/**
 * How far to believe the map at each guide frame, for an instrument.
 *
 * Only where both takes strike a note. A ringing chord does change, as strings
 * beat and die away, but never in the same way twice, and following that would
 * stretch the sustain for nothing. Measured halfway between two attacks, the
 * curve strays 2 to 6 ms from a straight line instead of 15 to 31.
 */
function attackEvidence(
  guide: FeatureTrack,
  dub: FeatureTrack,
  map: Float32Array,
): Float32Array {
  const inGuide = attacks(guide);
  const inDub = attacks(dub);
  const out = new Float32Array(map.length);
  for (let i = 0; i < map.length; i++) {
    const at = Math.min(dub.frameCount - 1, Math.max(0, Math.round(map[i]!)));
    let near = 0;
    for (let k = Math.max(0, at - 1); k <= Math.min(dub.frameCount - 1, at + 1); k++) {
      near = Math.max(near, inDub[k]!);
    }
    out[i] = Math.sqrt(inGuide[i]! * near);
  }
  return out;
}

/** Where a note is struck, 0 to 1: how much the onset bands rise in one frame. */
function attacks(track: FeatureTrack): Float32Array {
  const n = track.frameCount;
  const out = new Float32Array(n);
  for (let i = 1; i < n; i++) {
    let rise = 0;
    for (let b = 0; b < ONSET_SIZE; b++) {
      const before = track.onset[(i - 1) * ONSET_SIZE + b]!;
      rise += Math.max(0, track.onset[i * ONSET_SIZE + b]! - before);
    }
    out[i] = rise * track.loudness[i]!;
  }
  const top = Float32Array.from(out).sort()[Math.floor(0.97 * (n - 1))]! || 1;
  for (let i = 0; i < n; i++) {
    out[i] = Math.max(0, Math.min(1, out[i]! / top) - ATTACK_FLOOR) / (1 - ATTACK_FLOOR);
  }
  return out;
}

/** Sibilance above which a frame counts as an s, ch or f. */
const SIBILANT_AT = 0.45;
/** Longest run to protect, in seconds. */
const SIBILANT_MAX = 0.28;

/**
 * Marks the guide frames whose dub material is a short sibilant.
 *
 * Only short runs. A real s or ch lasts a fraction of a second, and refusing to
 * stretch anything noisy for as long as it happens to last would hand the
 * correction nowhere to go — a take that is broadly hissy would simply stop
 * being alignable.
 */
function sibilantRuns(dub: FeatureTrack, map: Float32Array): Float32Array {
  const resist = new Float32Array(map.length);
  const longest = Math.round((SIBILANT_MAX * dub.sampleRate) / HOP);

  // Sibilance sampled along the map, so it is indexed by guide frame like the
  // curve it will shape.
  const along = new Float32Array(map.length);
  for (let i = 0; i < map.length; i++) {
    const at = Math.min(dub.frameCount - 1, Math.max(0, Math.round(map[i]!)));
    along[i] = dub.sibilance[at]!;
  }

  let start = -1;
  for (let i = 0; i <= along.length; i++) {
    const hot = i < along.length && along[i]! >= SIBILANT_AT;
    if (hot && start < 0) start = i;
    if (!hot && start >= 0) {
      if (i - start <= longest) {
        // Taper the ends, so the curve bends into and out of the protected run
        // instead of stepping.
        const edge = Math.max(1, Math.round((i - start) / 4));
        for (let k = start; k < i; k++) {
          const into = Math.min(k - start + 1, i - k, edge) / edge;
          resist[k] = Math.min(1, into);
        }
      }
      start = -1;
    }
  }
  return resist;
}

/** One guide, one double — the shape the offline tools use. */
export const alignTake = (
  guide: DecodedAudio,
  dub: DecodedAudio,
  settings: AlignSettings,
  hooks: AlignHooks = {},
): Promise<AlignResult> =>
  alignAgainst(prepareGuide(guide, settings), dub, settings, hooks);
