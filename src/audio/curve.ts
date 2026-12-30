/**
 * Shaping the raw DTW path into a warp curve you would want to hear.
 *
 * The path out of the DTW is optimal in the cost sense and frequently horrible
 * in the musical sense: it is quantised to the feature hop, it jitters inside
 * held vowels where many alignments cost almost the same, and it will happily
 * spend its whole slope budget on a breath. Everything here works on the
 * *shift* — the deviation from a straight line — because that is the quantity
 * the user is actually dialling: smoothing a shift of zero leaves it at zero,
 * whereas smoothing the raw mapping would drag the overall tempo around.
 */

export interface CurveOptions {
  /**
   * Per-frame resistance to being stretched, 0 to 1, indexed like the curve.
   *
   * A stretched s hisses: overlap-add has to reuse material, and reused noise
   * combs against itself. The length of an s is also the least audible thing
   * about it, so it keeps its own and the correction it would have absorbed
   * goes to the vowels either side. The words still land in the same place.
   */
  resist?: Float32Array;
  /**
   * How much each frame's measured position is worth, 0 to 1, indexed like the
   * curve: near zero in silence, low through a held vowel, high at a transition.
   *
   * In silence, and all through a held note, one offset matches as well as the
   * next, so the matcher's path there is arbitrary. Where this is low the curve
   * bridges between the frames that did have something to say. That is also what
   * lets a cold start be met exactly: the correction it needs is ramped in
   * through the silence before it, where nothing plays.
   */
  evidence?: Float32Array;
  /** Run straight between the frames with evidence rather than curving through them. */
  straight?: boolean;
  /** How much of the measured correction to apply, 0–1. */
  strength: number;
  /** Length over which the curve resists bending, in frames. */
  smoothingFrames: number;
  /** Largest local time-stretch, as a ratio > 1 (1.3 = ±30%). */
  maxRatio: number;
}

/** Bending length per frame of smoothing asked for. */
const BEND = 0.3;
/** What a frame with no evidence still weighs, so the fit is never undecided. */
const LEAST_EVIDENCE = 0.001;
/** Pull towards an even pace everywhere, just enough to straighten silence. */
const EVEN_PACE = 0.001;
/** The two above, for a curve meant to run straight between attacks. */
const STRAIGHT_LEAST = 1e-5;
const STRAIGHT_PACE = 0.3;
/**
 * The same pull on material that resists being stretched. Firm, not rigid: at
 * 100 the sibilants pushed the phonemes either side of them off their mark.
 */
const RESIST_PACE = 3;
/** Weight that holds both ends in place. */
const PIN = 1e7;

/** Penalty, over-relaxation, pass limit and tolerance (frames) of the solver. */
const RHO = 10;
const RELAX = 1.6;
const PASSES = 200;
const SETTLED = 1e-4;

/**
 * Solves the symmetric pentadiagonal system the fit comes down to.
 *
 * Factored once and reused for every pass, so a pass costs one sweep each way.
 */
class Pentadiagonal {
  private readonly d: Float64Array;
  private readonly e: Float64Array;
  private readonly f: Float64Array;

  /** Takes the diagonal and the two off-diagonals, and overwrites them. */
  constructor(diagonal: Float64Array, first: Float64Array, second: Float64Array) {
    const n = diagonal.length;
    for (let i = 0; i < n; i++) {
      if (i >= 2) {
        const f = second[i - 2]!;
        first[i - 1] = first[i - 1]! - f * diagonal[i - 2]! * first[i - 2]!;
      }
      if (i >= 1) {
        first[i - 1] = first[i - 1]! / diagonal[i - 1]!;
        diagonal[i] = diagonal[i]! - first[i - 1]! ** 2 * diagonal[i - 1]!;
      }
      if (i >= 2) diagonal[i] = diagonal[i]! - second[i - 2]! ** 2 * diagonal[i - 2]!;
      if (i + 2 < n) second[i] = second[i]! / diagonal[i]!;
    }
    this.d = diagonal;
    this.e = first;
    this.f = second;
  }

  solve(b: Float64Array): void {
    const { d, e, f } = this;
    const n = d.length;
    for (let i = 1; i < n; i++) {
      b[i] = b[i]! - e[i - 1]! * b[i - 1]! - (i >= 2 ? f[i - 2]! * b[i - 2]! : 0);
    }
    for (let i = 0; i < n; i++) b[i] = b[i]! / d[i]!;
    for (let i = n - 2; i >= 0; i--) {
      b[i] = b[i]! - e[i]! * b[i + 1]! - (i + 2 < n ? f[i]! * b[i + 2]! : 0);
    }
  }
}

/**
 * The smoothest curve that passes where the evidence is, inside the limits.
 *
 * This used to be a sequence of steps: average the shift, hold the sibilants,
 * clamp the slope, then hand whatever no longer added up to every frame of the
 * take in equal shares. The last step was the costly one. A correction refused
 * at one syllable came back as a displacement of all the others, and on speech
 * a path that was 2.6 ms out on average became a curve 8.7 ms out.
 *
 * So it is solved as one problem instead. Minimise the distance to the path,
 * weighted by evidence, plus the bending of the curve, plus the stretch put on
 * sibilants, with the stretch limit as a hard constraint. What one syllable
 * cannot absorb is then made up right beside it. The method is ADMM: a linear
 * solve that ignores the limit, a clamp that enforces it, and a running record
 * of the disagreement until the two agree.
 *
 * @param map - Per guide frame, the dub frame it maps to (from the DTW).
 * @returns A monotonic curve with the same endpoints, obeying `maxRatio`.
 */
export function shapeWarpCurve(map: Float32Array, options: CurveOptions): Float32Array {
  const n = map.length;
  if (n < 3) return map.slice();

  const slope = (map[n - 1]! - map[0]!) / (n - 1);
  const lowest = Math.max(1e-6, slope / options.maxRatio) - slope;
  const highest = slope * options.maxRatio - slope;

  const target = new Float64Array(n);
  for (let i = 0; i < n; i++) target[i] = (map[i]! - map[0]! - i * slope) * options.strength;

  const evidence =
    options.evidence && options.evidence.length >= n ? options.evidence : undefined;
  const resist = options.resist && options.resist.length >= n ? options.resist : undefined;

  const bend = (BEND * options.smoothingFrames) ** 4;
  const even = options.straight ? STRAIGHT_PACE : EVEN_PACE;
  const least = options.straight ? STRAIGHT_LEAST : LEAST_EVIDENCE;
  const weight = new Float64Array(n);
  for (let i = 0; i < n; i++) weight[i] = Math.max(least, evidence ? evidence[i]! : 1);
  weight[0] = PIN;
  weight[n - 1] = PIN;

  const pace = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    pace[i] = even + RESIST_PACE * (resist ? Math.min(1, Math.max(0, resist[i]!)) : 0);
  }

  const diagonal = weight.slice();
  const first = new Float64Array(n);
  const second = new Float64Array(n);
  for (let i = 0; i < n - 1; i++) {
    const k = pace[i]! + RHO;
    diagonal[i] = diagonal[i]! + k;
    diagonal[i + 1] = diagonal[i + 1]! + k;
    first[i] = first[i]! - k;
  }
  for (let i = 0; i + 2 < n; i++) {
    diagonal[i] = diagonal[i]! + bend;
    diagonal[i + 1] = diagonal[i + 1]! + 4 * bend;
    diagonal[i + 2] = diagonal[i + 2]! + bend;
    first[i] = first[i]! - 2 * bend;
    first[i + 1] = first[i + 1]! - 2 * bend;
    second[i] = second[i]! + bend;
  }
  const system = new Pentadiagonal(diagonal, first, second);

  // `shift` ignores the limit, `step` obeys it, `owed` is what they disagree by.
  const shift = new Float64Array(n);
  const step = new Float64Array(n - 1);
  const owed = new Float64Array(n - 1);
  for (let pass = 0; pass < PASSES; pass++) {
    for (let i = 0; i < n; i++) shift[i] = weight[i]! * target[i]!;
    for (let i = 0; i < n - 1; i++) {
      const pull = RHO * (step[i]! - owed[i]!);
      shift[i] = shift[i]! - pull;
      shift[i + 1] = shift[i + 1]! + pull;
    }
    system.solve(shift);

    let worst = 0;
    for (let i = 0; i < n - 1; i++) {
      const wanted = shift[i + 1]! - shift[i]!;
      const relaxed = RELAX * wanted + (1 - RELAX) * step[i]!;
      const allowed = Math.min(highest, Math.max(lowest, relaxed + owed[i]!));
      owed[i] = owed[i]! + relaxed - allowed;
      worst = Math.max(worst, Math.abs(wanted - allowed), Math.abs(allowed - step[i]!));
      step[i] = allowed;
    }
    if (worst < SETTLED) break;
  }

  // The last rounding: exactly inside the limit, exactly on both ends.
  let sum = 0;
  for (let i = 0; i < n - 1; i++) sum += step[i]!;
  for (let pass = 0; pass < 12 && Math.abs(sum) > 1e-6; pass++) {
    const share = sum / (n - 1);
    sum = 0;
    for (let i = 0; i < n - 1; i++) {
      step[i] = Math.min(highest, Math.max(lowest, step[i]! - share));
      sum += step[i]!;
    }
  }

  const out = new Float32Array(n);
  let at = map[0]!;
  out[0] = at;
  for (let i = 1; i < n; i++) {
    at += slope + step[i - 1]!;
    out[i] = at;
  }
  return out;
}

/** Largest absolute shift in the curve, in frames — reported back to the user. */
export function peakShiftFrames(curve: Float32Array): number {
  const n = curve.length;
  if (n < 2) return 0;
  const slope = curve[n - 1]! / (n - 1);
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(curve[i]! - i * slope));
  return peak;
}
