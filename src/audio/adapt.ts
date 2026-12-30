/**
 * Hearing one voice as the other.
 *
 * Two singers, or one singer a third higher, shape the same vowel differently,
 * and the matcher sees that difference in every frame. But once a first pass
 * has paired the frames up, the difference can be learnt: a linear map from the
 * double's spectral bands to the lead's, fitted over all the pairs. Matching
 * again through it compares what is being sung rather than who sings it. The
 * same alternation is what canonical time warping does (Luo, Chen and Su,
 * "Singing Voice Correction Using Canonical Time Warping", 2017).
 *
 * On sung takes it brings the error between two singers from 18 ms to 14. Even
 * fitted on the true pairs it would only reach 13, so more passes, or a cleverer
 * map, have nothing left to win.
 */
import { FEATURE_SIZE, type FeatureTrack } from "./features.js";

const BANDS = FEATURE_SIZE - 1;

/** Pull towards leaving the voice alone, against the evidence of the pairs. */
const STIFFNESS = 0.1;
/** Loudness below which a pair says nothing about either voice. */
const HEARD = 0.25;
/** Weight of pairs, in frames, below which there is too little to learn from. */
const ENOUGH = 20;

/** @param map - Per guide frame, the dub frame it maps to. */
export function adaptVoice(
  dub: FeatureTrack,
  guide: FeatureTrack,
  map: Float32Array,
): FeatureTrack {
  // Normal equations of a ridge regression pulled towards the identity.
  const xx = new Float64Array(BANDS * BANDS);
  const xy = new Float64Array(BANDS * BANDS);
  let mass = 0;
  let power = 0;
  for (let i = 0; i < map.length; i++) {
    const j = Math.min(dub.frameCount - 1, Math.max(0, Math.round(map[i]!)));
    const weight = Math.min(guide.loudness[i]!, dub.loudness[j]!);
    if (weight < HEARD) continue;
    const x = j * FEATURE_SIZE;
    const y = i * FEATURE_SIZE;
    mass += weight;
    for (let a = 0; a < BANDS; a++) {
      const xa = weight * dub.data[x + a]!;
      power += xa * dub.data[x + a]!;
      for (let b = 0; b < BANDS; b++) {
        xx[a * BANDS + b] = xx[a * BANDS + b]! + xa * dub.data[x + b]!;
        xy[a * BANDS + b] = xy[a * BANDS + b]! + xa * guide.data[y + b]!;
      }
    }
  }
  if (mass < ENOUGH) return dub;
  const ridge = (STIFFNESS * power) / BANDS;
  for (let a = 0; a < BANDS; a++) {
    xx[a * BANDS + a] = xx[a * BANDS + a]! + ridge;
    xy[a * BANDS + a] = xy[a * BANDS + a]! + ridge;
  }

  // Gauss-Jordan without pivoting: the matrix is positive definite.
  for (let k = 0; k < BANDS; k++) {
    const pivot = xx[k * BANDS + k]!;
    for (let c = 0; c < BANDS; c++) {
      xx[k * BANDS + c] = xx[k * BANDS + c]! / pivot;
      xy[k * BANDS + c] = xy[k * BANDS + c]! / pivot;
    }
    for (let r = 0; r < BANDS; r++) {
      if (r === k) continue;
      const factor = xx[r * BANDS + k]!;
      for (let c = 0; c < BANDS; c++) {
        xx[r * BANDS + c] = xx[r * BANDS + c]! - factor * xx[k * BANDS + c]!;
        xy[r * BANDS + c] = xy[r * BANDS + c]! - factor * xy[k * BANDS + c]!;
      }
    }
  }

  const data = new Float32Array(dub.data.length);
  for (let frame = 0; frame < dub.frameCount; frame++) {
    const at = frame * FEATURE_SIZE;
    let before = 0;
    let after = 0;
    for (let b = 0; b < BANDS; b++) {
      let sum = 0;
      for (let a = 0; a < BANDS; a++) sum += dub.data[at + a]! * xy[a * BANDS + b]!;
      data[at + b] = sum;
      after += sum * sum;
      before += dub.data[at + b]! ** 2;
    }
    // Same share of the vector as before, so the quiet axis keeps its meaning.
    const scale = after > 1e-12 ? Math.sqrt(before / after) : 0;
    for (let b = 0; b < BANDS; b++) data[at + b] = data[at + b]! * scale;
    data[at + BANDS] = dub.data[at + BANDS]!;
  }
  return { ...dub, data };
}
