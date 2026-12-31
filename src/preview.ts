/**
 * The waveforms in the dialog.
 *
 * Read straight from the clips' own files. Rendering would be simpler and
 * exact, but Live plays what it renders, and nobody wants every take blurted
 * out before they have even picked a setting. The picture is a guide for the
 * eye only: the alignment itself always works from a real render.
 *
 * Nothing in here may stop the dialog from opening. A file that cannot be read,
 * an mp3 or one that is offline, gives a lane without a waveform.
 */
import * as fs from "node:fs/promises";
import { deinterleave, readExtendedFloat } from "./audio/codec.js";

/** Quietest level the picture keeps, dBFS. One byte spans from here to 0. */
export const PREVIEW_FLOOR_DB = -80;
/** Most frames read for one column; longer ones are sampled from their start. */
const FRAMES_PER_COLUMN = 8192;

/** What is needed of a clip, so this can be tried without Live. */
export interface PreviewClip {
  filePath: string;
  /** Beats in the arrangement. */
  startTime: number;
  endTime: number;
  startMarker: number;
  endMarker: number;
  warping: boolean;
  warpMarkers?: unknown;
  looping?: boolean;
  loopStart?: number;
  loopEnd?: number;
}

interface PcmFile {
  sampleRate: number;
  channels: number;
  bits: number;
  float: boolean;
  little: boolean;
  dataAt: number;
  frames: number;
}

/** Finds the samples without loading the file: only chunk headers are read. */
async function openPcm(file: fs.FileHandle): Promise<PcmFile> {
  const size = (await file.stat()).size;
  const read = async (at: number, count: number): Promise<DataView> => {
    const bytes = new Uint8Array(count);
    await file.read(bytes, 0, count, at);
    return new DataView(bytes.buffer);
  };
  const tag = (view: DataView, at: number) =>
    String.fromCharCode(...[0, 1, 2, 3].map((k) => view.getUint8(at + k)));

  const container = tag(await read(0, 12), 0);
  const wav = container === "RIFF";
  if (!wav && container !== "FORM") throw new Error(`no preview for a ${container} file`);

  const out: PcmFile = {
    sampleRate: 0, channels: 0, bits: 0, float: false, little: wav, dataAt: -1, frames: 0,
  };
  let bytes = 0;
  for (let at = 12; at + 8 <= size; ) {
    const header = await read(at, 8);
    const length = header.getUint32(4, wav);
    const id = tag(header, 0);
    if (id === "fmt ") {
      const b = await read(at + 8, 40);
      let format = b.getUint16(0, true);
      if (format === 0xfffe && length >= 40) format = b.getUint16(24, true);
      if (format !== 1 && format !== 3) throw new Error("no preview for compressed audio");
      out.channels = b.getUint16(2, true);
      out.sampleRate = b.getUint32(4, true);
      out.bits = b.getUint16(14, true);
      out.float = format === 3;
    } else if (id === "COMM") {
      const b = await read(at + 8, 24);
      out.channels = b.getUint16(0);
      out.bits = b.getUint16(6);
      out.sampleRate = readExtendedFloat(b, 8);
      const kind = length >= 22 ? tag(b, 18) : "NONE";
      out.float = kind.toLowerCase() === "fl32";
      out.little = kind === "sowt";
    } else if (id === "data") {
      out.dataAt = at + 8;
      bytes = Math.min(length, size - out.dataAt);
    } else if (id === "SSND") {
      const skip = (await read(at + 8, 8)).getUint32(0);
      out.dataAt = at + 16 + skip;
      bytes = Math.min(length - 8 - skip, size - out.dataAt);
    }
    at += 8 + length + (length % 2);
  }
  if (out.dataAt < 0 || !out.channels || !out.sampleRate || !out.bits) {
    throw new Error("no samples found");
  }
  out.frames = Math.floor(bytes / ((out.bits >> 3) * out.channels));
  return out;
}

interface Anchor {
  beat: number;
  seconds: number;
}

/** Reads warp markers whatever their fields are called, or gives up. */
function anchorsOf(markers: unknown, fileSeconds: number, sampleRate: number): Anchor[] {
  if (!Array.isArray(markers)) return [];
  const out: Anchor[] = [];
  for (const marker of markers as Record<string, unknown>[]) {
    if (!marker || typeof marker !== "object") return [];
    const field = (pattern: RegExp) =>
      Object.entries(marker).find(([k, v]) => pattern.test(k) && typeof v === "number")?.[1];
    const beat = field(/beat/i);
    const seconds = field(/sample|sec/i);
    if (typeof beat !== "number" || typeof seconds !== "number") return [];
    out.push({ beat, seconds });
  }
  out.sort((a, b) => a.beat - b.beat);
  // Counted in samples rather than seconds: far beyond the end of the file.
  if (out.some((a) => a.seconds > fileSeconds * 4 + 60)) {
    for (const a of out) a.seconds /= sampleRate;
  }
  return out;
}

/** Where in its file a clip reads at `beat` of the arrangement, in seconds. */
function reader(clip: PreviewClip, tempo: number, pcm: PcmFile): (beat: number) => number {
  const perBeat = 60 / tempo;
  if (!clip.warping) {
    // An unwarped clip plays its file at its own speed, so its markers say
    // which unit they are in by which one makes the lengths agree.
    const span = clip.endMarker - clip.startMarker;
    const beats = clip.endTime - clip.startTime;
    const inBeats = Math.abs(span - beats) < Math.abs(span - beats * perBeat) * 0.1;
    const from = clip.startMarker * (inBeats ? perBeat : 1);
    return (beat) => from + (beat - clip.startTime) * perBeat;
  }

  const anchors = anchorsOf(clip.warpMarkers, pcm.frames / pcm.sampleRate, pcm.sampleRate);
  const loop = clip.looping === true && clip.loopEnd! > clip.loopStart!;
  return (beat) => {
    let at = clip.startMarker + beat - clip.startTime;
    if (loop && at >= clip.loopEnd!) {
      at = clip.loopStart! + ((at - clip.loopStart!) % (clip.loopEnd! - clip.loopStart!));
    }
    if (anchors.length < 2) {
      const only = anchors[0];
      return only ? only.seconds + (at - only.beat) * perBeat : at * perBeat;
    }
    let k = 0;
    while (k < anchors.length - 2 && anchors[k + 1]!.beat <= at) k++;
    const a = anchors[k]!;
    const b = anchors[k + 1]!;
    return a.seconds + ((at - a.beat) * (b.seconds - a.seconds)) / (b.beat - a.beat || 1);
  };
}

const toByte = (amplitude: number): number =>
  Math.round(
    255 * Math.min(1, Math.max(0, 1 - (20 * Math.log10(amplitude + 1e-9)) / PREVIEW_FLOOR_DB)),
  );

/**
 * One track over the selection, as `columns` peaks followed by `columns` RMS
 * levels, a byte each, in base64.
 *
 * @returns Nothing when no clip could be read.
 */
export async function previewTrack(
  clips: PreviewClip[],
  from: number,
  to: number,
  tempo: number,
  columns: number,
): Promise<string | undefined> {
  const out = new Uint8Array(columns * 2);
  const beatsPerColumn = (to - from) / columns;
  let drawn = false;

  for (const clip of clips) {
    let file: fs.FileHandle | undefined;
    try {
      file = await fs.open(clip.filePath);
      const pcm = await openPcm(file);
      const at = reader(clip, tempo, pcm);
      const frameBytes = (pcm.bits >> 3) * pcm.channels;
      const first = Math.max(0, Math.floor((clip.startTime - from) / beatsPerColumn));
      const last = Math.min(columns, Math.ceil((clip.endTime - from) / beatsPerColumn));

      // Neighbouring columns in one read, a second or so at a time.
      const batch = 256;
      for (let c = first; c < last; c += batch) {
        const upTo = Math.min(last, c + batch);
        const edges: number[] = [];
        for (let k = c; k <= upTo; k++) {
          const beat = Math.min(clip.endTime, Math.max(clip.startTime, from + k * beatsPerColumn));
          edges.push(Math.round(at(beat) * pcm.sampleRate));
        }
        const wide = edges[edges.length - 1]! - edges[0]! > FRAMES_PER_COLUMN * edges.length;
        const load = async (start: number, end: number) => {
          const a = Math.min(pcm.frames, Math.max(0, start));
          const b = Math.min(pcm.frames, Math.max(a, end));
          const bytes = new Uint8Array((b - a) * frameBytes);
          if (b > a) await file!.read(bytes, 0, bytes.length, pcm.dataAt + a * frameBytes);
          const { channels } = deinterleave(
            new DataView(bytes.buffer), 0, bytes.length, pcm.channels, pcm.bits, pcm.float, pcm.little,
          );
          return { a, b, channels };
        };
        // A loop jumps back inside the batch; read those columns one by one.
        const ordered = edges.every((e, i) => i === 0 || e >= edges[i - 1]!);
        const shared = ordered && !wide ? await load(edges[0]!, edges[edges.length - 1]!) : undefined;

        for (let k = c; k < upTo; k++) {
          const start = edges[k - c]!;
          let end = edges[k - c + 1]!;
          if (end <= start) end = start + Math.round((beatsPerColumn * 60 * pcm.sampleRate) / tempo);
          end = Math.min(end, start + FRAMES_PER_COLUMN);
          const block = shared ?? (await load(start, end));
          let peak = 0;
          let sum = 0;
          let count = 0;
          for (const channel of block.channels) {
            for (let i = Math.max(start, block.a); i < Math.min(end, block.b); i++) {
              const x = channel[i - block.a]!;
              peak = Math.max(peak, Math.abs(x));
              sum += x * x;
              count++;
            }
          }
          out[k] = toByte(peak);
          out[columns + k] = toByte(Math.sqrt(sum / Math.max(1, count)));
        }
      }
      drawn = true;
    } catch (error) {
      console.log(`[Ablign] no waveform for ${clip.filePath}: ${String(error)}`);
    } finally {
      await file?.close();
    }
  }
  return drawn ? Buffer.from(out).toString("base64") : undefined;
}
