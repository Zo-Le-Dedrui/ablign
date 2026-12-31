/**
 * Drums: move the hits, leave the hits alone.
 *
 * A drum is all attack. Stretching through one softens it, and a grain that
 * slides even a few milliseconds to find a smooth join plays it twice. So hits
 * are found to the millisecond in both takes and paired, each one is then
 * copied across untouched at its new place, and only the tail between two hits
 * gives or takes the difference. It is what a drum editor does by hand with a
 * slice and a crossfade.
 */

/** Envelope step in samples, under 1.5 ms at 44.1 kHz. */
const STEP = 64;
/** Shortest distance between two hits, in seconds. Closer than this is a flam. */
const APART = 0.045;
/** What a rise is measured against: this long before it, in seconds. */
const BEFORE = 0.008;
/** Rise, in nepers summed over the bands, that makes a hit. */
const RISE = 0.7;
/** Level under the take's loudest at which nothing counts as a hit, dB. */
const FLOOR_DB = 45;
/** How far the curve may be from a hit and still claim it, in seconds. */
const REACH = 0.03;
/** Copied untouched before and after each hit, in seconds. */
const HEAD = 0.018;
const BODY = 0.03;

/** Where each hit starts, in samples, earliest first. */
export function findHits(mono: Float32Array, sampleRate: number): number[] {
  const n = Math.floor(mono.length / STEP);
  // Three bands, so a hat over a ringing kick still shows.
  const cuts = [200, 3000].map((hz) => 1 - Math.exp((-2 * Math.PI * hz) / sampleRate));
  const bands = [0, 1, 2].map(() => new Float32Array(n));
  let low = 0;
  let mid = 0;
  for (let i = 0; i < n; i++) {
    let a = 0;
    let b = 0;
    let c = 0;
    for (let k = i * STEP; k < (i + 1) * STEP; k++) {
      const x = mono[k]!;
      low += cuts[0]! * (x - low);
      mid += cuts[1]! * (x - mid);
      a += low * low;
      b += (mid - low) ** 2;
      c += (x - mid) ** 2;
    }
    bands[0]![i] = a / STEP;
    bands[1]![i] = b / STEP;
    bands[2]![i] = c / STEP;
  }

  const back = Math.max(1, Math.round((BEFORE * sampleRate) / STEP));
  const rise = new Float32Array(n);
  for (const band of bands) {
    let top = 0;
    for (let i = 0; i < n; i++) top = Math.max(top, band[i]!);
    const floor = top * 10 ** (-FLOOR_DB / 10) + 1e-12;
    for (let i = 1; i < n; i++) {
      let quiet = 0;
      const from = Math.max(0, i - back);
      for (let k = from; k < i; k++) quiet = Math.max(quiet, band[k]!);
      rise[i] = rise[i]! + Math.max(0, Math.log((band[i]! + floor) / (quiet + floor)));
    }
  }

  const apart = Math.round((APART * sampleRate) / STEP);
  const hits: number[] = [];
  for (let i = 1; i < n; i++) {
    if (rise[i]! < RISE) continue;
    let tallest = true;
    for (let k = Math.max(0, i - apart); k <= Math.min(n - 1, i + apart); k++) {
      if (rise[k]! > rise[i]! || (rise[k]! === rise[i]! && k < i)) tallest = false;
    }
    if (tallest) hits.push(i * STEP);
  }
  return hits;
}

export interface HitCurve {
  inputAt: (outputSample: number) => number;
  /** Whether the output at this sample is to be copied rather than fitted. */
  locked: (outputSample: number) => boolean;
  peakShift: number;
}

/**
 * Turns the matcher's curve into one that carries every hit across whole.
 *
 * @param inputAt - The matcher's curve at full strength, output to input sample.
 * @returns Nothing when there are too few hits to go by.
 */
export function followHits(
  guide: number[],
  dub: number[],
  inputAt: (outputSample: number) => number,
  options: { sampleRate: number; strength: number; maxRatio: number },
): HitCurve | undefined {
  const { sampleRate, strength, maxRatio } = options;
  const reach = REACH * sampleRate;
  const nearest = (list: number[], to: number): number => {
    let best = -1;
    for (let i = 0; i < list.length; i++) {
      if (best < 0 || Math.abs(list[i]! - to) < Math.abs(list[best]! - to)) best = i;
    }
    return best;
  };

  // Pair each hit with the one the curve points at, if both agree.
  const expected = guide.map(inputAt);
  const pairs: { out: number; from: number }[] = [];
  const paired = new Set<number>();
  guide.forEach((out, g) => {
    const d = nearest(dub, expected[g]!);
    if (d < 0 || Math.abs(dub[d]! - expected[g]!) > reach) return;
    if (nearest(expected, dub[d]!) !== g) return;
    paired.add(d);
    pairs.push({ out: dub[d]! + (out - dub[d]!) * strength, from: dub[d]! });
  });
  if (pairs.length < 2) return undefined;

  // A hit only the double plays has nothing to land on, but must still cross in
  // one piece: carry it with its neighbours.
  const known = [...pairs];
  dub.forEach((from, d) => {
    if (paired.has(d)) return;
    const next = known.findIndex((p) => p.from > from);
    const a = known[next < 0 ? known.length - 1 : Math.max(0, next - 1)]!;
    const b = next < 0 ? a : known[next]!;
    const blend = b.from > a.from ? Math.min(1, Math.max(0, (from - a.from) / (b.from - a.from))) : 0;
    pairs.push({ out: from + (a.out - a.from) * (1 - blend) + (b.out - b.from) * blend, from });
  });
  pairs.sort((a, b) => a.from - b.from);

  const head = HEAD * sampleRate;
  const body = BODY * sampleRate;
  const knots: { out: number; from: number }[] = [];
  const zones: [number, number][] = [];
  pairs.forEach((hit, i) => {
    const next = pairs[i + 1];
    const last = knots[knots.length - 1];
    // Close hits share what room there is.
    const gap = next ? next.from - hit.from : Infinity;
    const after = Math.min(body, Math.max(0, gap - head) / 2);
    let start = { out: hit.out - head, from: hit.from - head };
    if (last) {
      const read = Math.max(1, start.from - last.from);
      const play = Math.min(read * maxRatio, Math.max(read / maxRatio, start.out - last.out));
      start = { out: last.out + play, from: last.from + read };
    }
    const shift = start.out - start.from;
    const end = { out: hit.from + after + shift, from: hit.from + after };
    knots.push(start, end);
    zones.push([start.out, end.out]);
  });

  const find = (at: number): number => {
    let low = 0;
    let high = knots.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (knots[middle]!.out <= at) low = middle + 1;
      else high = middle;
    }
    return low - 1;
  };
  // Outside the first and last hits the take simply keeps their shift.
  const first = knots[0]!;
  const end = knots[knots.length - 1]!;
  return {
    inputAt: (at) => {
      const k = find(at);
      if (k < 0) return at - first.out + first.from;
      if (k === knots.length - 1) return at - end.out + end.from;
      const a = knots[k]!;
      const b = knots[k + 1]!;
      return a.from + ((at - a.out) * (b.from - a.from)) / Math.max(1, b.out - a.out);
    },
    locked: (at) => {
      const k = find(at);
      return k < 0 || k === knots.length - 1 || k % 2 === 0;
    },
    peakShift: pairs.reduce((m, p) => Math.max(m, Math.abs(p.out - p.from)), 0),
  };
}
