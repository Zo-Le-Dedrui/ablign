/**
 * The waveforms in the dialog.
 *
 * Drawn from Live's own render of each track. Reading the clips' files would
 * need no render at all, and 1.5.0 did that, but Live runs extensions without
 * access to the project's samples, so every lane came up empty. The render is
 * kept and used again for the alignment, so nothing is rendered twice.
 */
import type { DecodedAudio } from "./audio/codec.js";

/** Quietest level the picture keeps, dBFS. One byte spans from here to 0. */
export const PREVIEW_FLOOR_DB = -80;

const toByte = (amplitude: number): number =>
  Math.round(
    255 * Math.min(1, Math.max(0, 1 - (20 * Math.log10(amplitude + 1e-9)) / PREVIEW_FLOOR_DB)),
  );

/** `columns` peaks followed by `columns` RMS levels, a byte each, in base64. */
export function previewOf(audio: DecodedAudio, columns: number): string {
  const out = new Uint8Array(columns * 2);
  for (let c = 0; c < columns; c++) {
    const from = Math.floor((c * audio.length) / columns);
    const to = Math.max(from + 1, Math.floor(((c + 1) * audio.length) / columns));
    let peak = 0;
    let sum = 0;
    for (const channel of audio.channels) {
      for (let i = from; i < to; i++) {
        const x = channel[i] ?? 0;
        peak = Math.max(peak, Math.abs(x));
        sum += x * x;
      }
    }
    out[c] = toByte(peak);
    out[columns + c] = toByte(Math.sqrt(sum / ((to - from) * Math.max(1, audio.channels.length))));
  }
  return Buffer.from(out).toString("base64");
}
