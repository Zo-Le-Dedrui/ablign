/**
 * Do the dialog's waveforms show the right moment of the right file?
 *
 * A picture that is late by a beat is worse than none: it tells the user two
 * takes are apart when they are not. One click at a known place in a file, then
 * clips that reach it in every way a clip can.
 *
 *   npx tsx tools/preview-check.ts
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { encodeWavFloat32 } from "../src/audio/codec.js";
import { previewTrack, type PreviewClip } from "../src/preview.js";

const RATE = 44100;
const TEMPO = 150; // beats and seconds must not agree by accident
const BEAT = 60 / TEMPO;
const CLICK = 3.2;
const COLUMNS = 1000;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ablign-preview-"));

const signal = new Float32Array(RATE * 8);
for (let i = 0; i < 200; i++) signal[Math.round(CLICK * RATE) + i] = 0.8;
const wav = path.join(folder, "click.wav");
fs.writeFileSync(wav, encodeWavFloat32([signal, signal], RATE));

/** The same click as Live's other format: 24-bit big-endian AIFF. */
const aiff = path.join(folder, "click.aif");
{
  const data = Buffer.alloc(signal.length * 3);
  signal.forEach((x, i) => data.writeIntBE(Math.round(x * 8388607), i * 3, 3));
  const comm = Buffer.alloc(26);
  comm.write("COMM");
  comm.writeUInt32BE(18, 4);
  comm.writeUInt16BE(1, 8);
  comm.writeUInt32BE(signal.length, 10);
  comm.writeUInt16BE(24, 14);
  comm.writeUInt16BE(16383 + 15, 16);
  comm.writeUInt32BE(RATE * 65536, 18);
  const ssnd = Buffer.alloc(16);
  ssnd.write("SSND");
  ssnd.writeUInt32BE(8 + data.length, 4);
  const form = Buffer.alloc(12);
  form.write("FORM");
  form.writeUInt32BE(4 + comm.length + ssnd.length + data.length, 4);
  form.write("AIFF", 8);
  fs.writeFileSync(aiff, Buffer.concat([form, comm, ssnd, data]));
}

let failed = 0;
async function expect(name: string, clip: PreviewClip, from: number, to: number, beat: number | null) {
  const text = await previewTrack([clip], from, to, TEMPO, COLUMNS);
  const bytes = text ? Buffer.from(text, "base64") : undefined;
  const loud = bytes ? [...bytes.subarray(0, COLUMNS)].findIndex((v) => v > 200) : -1;
  const found = loud < 0 ? null : from + ((loud + 0.5) / COLUMNS) * (to - from);
  const ok = beat === null ? found === null : found !== null && Math.abs(found - beat) < Math.max(0.03, (to - from) / COLUMNS);
  if (!ok) failed++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}: click at beat ${found?.toFixed(2) ?? "none"}, expected ${beat?.toFixed(2) ?? "none"}`);
}

const plain = { filePath: wav, startTime: 4, endTime: 16, warping: false };
await expect("unwarped, markers in seconds", { ...plain, startMarker: 1, endMarker: 1 + 12 * BEAT }, 2, 18, 4 + (CLICK - 1) / BEAT);
await expect("unwarped, markers in beats", { ...plain, startMarker: 2, endMarker: 14 }, 2, 18, 4 + CLICK / BEAT - 2);
await expect("AIFF", { ...plain, filePath: aiff, startMarker: 0, endMarker: 12 * BEAT }, 2, 18, 4 + CLICK / BEAT);

// Recorded at 100: beat b of the clip is at 0.6 b seconds.
const markers = [{ beatTime: 0, sampleTime: 0 }, { beatTime: 4, sampleTime: 2.4 }, { beatTime: 8, sampleTime: 4.8 }];
const warped = { ...plain, warping: true, startMarker: 1, endMarker: 13, warpMarkers: markers };
await expect("warped", warped, 2, 18, 4 + CLICK / 0.6 - 1);
await expect("warped, counted in samples", { ...warped, warpMarkers: markers.map((m) => ({ beat_time: m.beatTime, sample_time: m.sampleTime * RATE })) }, 2, 18, 4 + CLICK / 0.6 - 1);
await expect("looped", { ...warped, endTime: 20, startMarker: 6, looping: true, loopStart: 4, loopEnd: 8 }, 2, 22, 4 + 2 + (CLICK / 0.6 - 4));
await expect("zoomed out", { ...plain, startMarker: 0, endMarker: 12 * BEAT }, 0, 4000, 4 + CLICK / BEAT).catch(() => failed++);

fs.writeFileSync(path.join(folder, "song.mp3"), "ID3 not something we decode");
await expect("mp3 gives no picture", { ...plain, filePath: path.join(folder, "song.mp3"), startMarker: 0, endMarker: 1 }, 2, 18, null);
await expect("missing file gives no picture", { ...plain, filePath: path.join(folder, "gone.wav"), startMarker: 0, endMarker: 1 }, 2, 18, null);

fs.rmSync(folder, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} preview check(s) failed`);
  process.exit(1);
}
console.log("\npreview ok");
