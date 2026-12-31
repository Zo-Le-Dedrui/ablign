/**
 * Do the dialog's waveforms show the right moment at the right level?
 *
 * A picture that is late is worse than none: it tells the user two takes are
 * apart when they are not. One click at a known place, long and short takes.
 *
 *   npx tsx tools/preview-check.ts
 */
import { previewOf, PREVIEW_FLOOR_DB } from "../src/preview.js";

const RATE = 44100;
const COLUMNS = 3000;
let failed = 0;
for (const [seconds, click] of [[9.8, 3.2], [240, 171.3], [0.05, 0.02]] as const) {
  const quiet = new Float32Array(Math.round(seconds * RATE));
  const loud = quiet.slice();
  loud[Math.round(click * RATE)] = 0.5;
  const bytes = Buffer.from(
    previewOf({ sampleRate: RATE, channels: [quiet, loud], length: loud.length }, COLUMNS),
    "base64",
  );
  const column = bytes.subarray(0, COLUMNS).indexOf(Math.max(...bytes.subarray(0, COLUMNS)));
  const found = ((column + 0.5) / COLUMNS) * seconds;
  const level = PREVIEW_FLOOR_DB * (1 - bytes[column]! / 255);
  const ok =
    bytes.length === COLUMNS * 2 &&
    Math.abs(found - click) <= seconds / COLUMNS + 1 / RATE &&
    Math.abs(level + 6) < 0.3;
  if (!ok) failed++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${seconds} s take: click at ${found.toFixed(3)} s, ${level.toFixed(1)} dB; expected ${click} s, -6.0 dB`);
}
if (failed) {
  console.error(`\n${failed} preview check(s) failed`);
  process.exit(1);
}
console.log("\npreview ok");
