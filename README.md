# Ablign

**An extension for Ableton Live by [Talismans Lab](https://enzoo.fr/en/)** that lines vocal doubles and backing takes up with your lead take, so the words land together instead of smearing.

Select a time range across the guide and one or more doubles → right-click → **Ablign to guide…** → tick which takes follow the lead, and they all come back time-aligned in one pass.

> This is a Live *extension*, not a plug-in. It installs into Live itself and runs from a right-click in the arrangement — it never sits in a device chain and does nothing in real time. It edits your Set when you ask it to, then gets out of the way.

**[Download Ablign on enzoo.fr](https://enzoo.fr/en/extensions.html)**: free, the link arrives by email.

Built on the Ableton Extensions SDK `1.0.0-beta.1`.

## How it works

1. Every selected track is rendered over the range with `renderPreFxAudio`. The guide is rendered and analysed **once**, however many doubles follow it.
2. Each render is reduced to one feature vector every 5.8 ms — 24 mel bands describing spectral shape, plus a "quiet" axis so silences match silences instead of correlating noise against noise. Alongside it, a separate set of decaying onset strengths: shape says *what* is sounding and holds steady through a syllable, so it is poor at saying *when* anything changed, and a short syllable is almost entirely change. The two are summed as costs rather than blended into one vector, which matters — two sustained frames score zero on the onset term and let the shape term decide alone. After [Ewert, Müller and Grosche](https://www.researchgate.net/publication/224461222_High_resolution_audio_synchronization_using_chroma_onset_features), who build the same thing on chroma.
3. Banded dynamic time warping finds the path between guide and double. The band is the **Max shift** setting, so the alignment cannot drift further than you allowed, and the cost stays linear in the length of the selection. Once that has paired the two takes up, the difference between the two voices is learnt from the pairs and the match is redone without it, twice, so another singer or a harmony is compared on what is sung rather than on who sings it.
4. The map is refined below the matcher's own resolution: fine envelopes of both takes, at sub-millisecond steps, are cross-correlated around each mapped position, and the few-millisecond residual they can still see bends the map before it is shaped. Envelopes rather than waveforms, because two performances share their energy contour but not their phase.
5. The warp curve is then fitted through that map in one optimisation: as smooth as **Smoothing** asks, never beyond **Max stretch**, scaled by **Strength**, pinned at both ends so the result occupies exactly the range you selected. Each instant counts by how much the sound is changing there, so attacks and transitions set the timing and held vowels are bridged.
6. WSOLA stretches the double along that curve and the result is imported as a new clip.

### Silence while it works

Live plays what it renders, and the API has no transport control, so a run would otherwise blurt the selection out of the speakers once per track with a click between each pass. Ablign mutes the ordinary tracks for the duration and restores them in a `finally`, so cancelling or failing still gives them back. Only tracks it actually muted are restored — your own mutes survive.

This is safe for the result: a track's mute sits downstream of its device chain, while `renderPreFxAudio` is taken upstream of all of it. If a render nonetheless comes back as digital silence, Ablign renders that track once more with monitoring restored, because silence alone cannot distinguish "the mute reached the render" from "there is nothing there".

`song.mainTrack` is never written to. It is typed as an ordinary `Track`, so `mainTrack.mute = true` compiles and looks harmless — and takes the Extension Host down about 37 ms later, with no exception and nothing in the log. `tools/safety-check.ts` reads the source to enforce that, since no type or runtime test can.

### Why it renders audio instead of warping the clip

`AudioClip.warpMarkers` is read-only in API 1.0.0 — the host interface has `audioclipGetWarpMarkers` and no setter. An extension cannot hand Live a warp map and let Live's engine stretch the clip, so Ablign does the stretching itself and gives you audio back. Two consequences follow, and neither is a bug:

- The result is **pre-FX**. `renderPreFxAudio` renders upstream of the track's device chain, so what gets aligned is the clip audio, not the processed sound.
- The result is **unwarped** and placed at the selected range. It sits where it was rendered; it will not follow a later tempo change.

## The controls

| Control | Default | What it does |
|---|---|---|
| **Type** | Voice | **Voice**, **Instrument** (guitar, bass, keys) or **Drums**. See below. |
| **Strength** | 100 % | How much of the measured correction to apply. 0 % is an exact bypass. |
| **Max shift** | 200 ms | The furthest a double may be moved, and the first control to reach for when a syllable lands on the wrong word. Also the DTW band, so raising it costs time and memory. |
| **Smoothing** | 60 ms | How strongly the warp curve resists bending. The raw path jitters inside held vowels where many alignments cost nearly the same. More of it stretches more gently, less follows the match more literally. |
| **Max stretch** | ±100 % | Local time-stretch limit. The matcher's own step pattern already caps the path slope at 2x, so 100 and above leave the limit inert; below that it only ever tightens. Lower it if a take warbles. |
| **Hold** | off | How strongly a take already in place resists being moved. Off is the most accurate reading when the takes give the matcher something to go on, and the most erratic when they do not. |
| **Silence** | −55 dB | Level below which a frame counts as silence. |
| **Put it** | Replace, original to a take lane | The aligned take lands on the track, and Live keeps the one it displaced on a take lane below. Also: a new audio track, or a new take lane. |

![The Ablign dialog: the guide in gold on top, the take to align in blue with the guide's outline drawn over it](docs/dialog.png)

The dialog shows every take over the selection, with the guide's outline drawn over each one, so an early or late take shows as a gap. Point at any control and the bottom of the window says what it does. Zoom with the buttons or Ctrl/Cmd and the wheel, drag a waveform to move along it, double-click a setting to put it back.

The waveforms come from Live's own render of each take, so clip gain, warping and fades are in the picture. That is why Ablign reads the takes before the window opens. The same renders are used for the alignment, so nothing is rendered twice.

### Voice, Instrument and Drums

A doubled guitar lines up by different things. In Instrument mode only the moments where both takes strike a note set the timing, the curve runs straight between them so a ringing chord is not stretched for nothing, and nothing is protected as a sibilant. Switching also sets Max shift to 80 ms and Hold to 50: a riff repeats, so with a voice's 200 ms of room the matcher can slip a whole note on a fast part. Keep Max shift below the gap between two notes.

`tools/instrument-takes.py` synthesises doubled parts with known note times (plucked strings, two performances each). Mean error at the attacks as heard, 12 takes of each, on parts nothing was tuned on:

| Part | Unaligned | Voice mode | Instrument mode |
|---|---|---|---|
| Strummed chords | 19.5 ms | 5.6 ms | **4.1 ms** |
| Picked notes | 18.7 ms | 4.0 ms | **1.9 ms** |
| Power chords, distorted | 19.8 ms | 6.0 ms | **4.7 ms** |
| Fast sixteenths, distorted | 19.3 ms | 25.9 ms | **6.0 ms** |
| Bass | 16.4 ms | 6.0 ms | **3.8 ms** |

Halfway between two attacks the curve strays 1 to 6 ms from a straight line, against 18 to 33 in Voice mode. It has not been tried on recorded guitars yet.

Drums mode does not stretch hits at all. It finds each one to the millisecond in both takes, pairs them, and copies each across untouched at its new place; only the tail between two hits is stretched to make up the difference. `tools/drum-takes.py` synthesises two performances of a part, each on its own kit. Same measure, 12 takes of each, on parts nothing was tuned on:

| Part | Unaligned | Voice mode | Drums mode |
|---|---|---|---|
| Rock beat | 16.9 ms | 4.8 ms | **1.4 ms** |
| Sixteenth hats | 14.2 ms | 7.8 ms | **2.3 ms** |
| Fills | 15.2 ms | 6.0 ms | **1.6 ms** |
| Half time | 18.2 ms | 5.7 ms | **1.4 ms** |
| Percussion loop | 14.8 ms | 6.8 ms | **1.8 ms** |

It is for a second performance or a layered loop. Do not use it between the microphones of one kit: they belong together, and moving one against the others breaks their phase. It has not been tried on recorded drums yet.

### When the double does not sing every word

A backing part often emphasises some words and leaves others alone. On the real take this was diagnosed from, four of the lead's thirteen syllables had no counterpart in the double within 900 ms — the double simply is not there.

The matcher still has to map those frames somewhere, and the quiet axis in the feature vector makes silence look actively wrong under a loud lead, so it reaches for whatever material is nearest and drags the path off the syllables that *did* have a counterpart. Where the lead sings and the double is silent, every column now costs the same, so the path coasts through instead of being pulled. Only when the silence is one-sided: where both takes are quiet the silence is real evidence, and flattening that too cost the synthetic bench 2.1 ms of mean lag against 12.8.

Measured on that take, over the nine syllables that do have counterparts, the result stops depending on the Max shift setting: 17 to 25 ms across 100, 200 and 300 ms against 16 to 37 before, and at most one syllable past 60 ms instead of two. It is one real example, so treat the numbers as a direction rather than a specification.

What no alignment can do is put a word where the double never sang one. Those four syllables stay silent in the result, and that is correct.

### When a syllable lands on the wrong word

Narrow **Max shift**. A wide setting is not the cautious choice: it is the licence for the matcher to reach two syllables away and take the wrong one, and the cost of doing so is small because a short syllable contributes few frames to the path.

This was diagnosed from a session log rather than from a bench. Every run reported a peak shift of 292 to 321 ms against the 300 ms limit — the alignment pinned against its own band, moving the take as far as it was allowed and no further. Raising the limit to 800 ms made it worse; dropping it to 100 ms fixed it. The default is now 200 ms, which measures identical to 300 on every bench here while halving the room to go astray, and a correction that wanted more says CLIPPED in the log.

### When the double is already tight

The takes that need the least work are the ones that go wrong. A double already within a few milliseconds gives the matcher no strong evidence anywhere, and where a phrase repeats a similar syllable, lining it up correctly and lining it up with the wrong repeat cost almost the same — so noise in the features decides. On the bench a double within 5 ms picks up 43 ms of spurious drift.

**Hold** prices that. The matcher pays for every change of pace, relative to what the material itself costs, so a path running straight pays nothing however far off it sits and only wandering costs. At 100 the drift falls to 12 ms.

It is off by default because it is a real trade: mean waveform lag goes from 2.1 ms to 5.4 when the features *did* have something to say. Raise it for takes that were tight to begin with, leave it down when a take genuinely needs moving.

Charging by distance from the diagonal rather than by pace changes was tried first and is the wrong shape — it punishes a steadily-late take as hard as a wandering one, and flattened real corrections to 14 ms at every setting from 0.001 up. Charging only the rows whose features look ambiguous was tried too, and stopped working entirely.

### Empty tracks

Dragging a range across three tracks catches the empty one sitting between them. A track with nothing over the selected range is left out of the list, and a render that comes back silent even with monitoring restored is skipped rather than aligned — aligning silence yields nonsense and placing it leaves a bounced empty clip behind.

### Selecting part of a clip

Both destinations that touch the original handle it. Replace clears the range, which splits a longer clip and leaves what sits outside untouched.

The new-track destination deactivates the take it stands in for, and `Clip.muted` is the whole clip or nothing — so a longer clip is split first. There is no split in the 1.0.0 API, but `clearClipsInRange` carves a region out of a clip (it is what the SDK's strip-silence example is built on), and clearing a hairline at each edge leaves the selected part standing on its own. The hairline is taken from *inside* the selection deliberately: the gap it leaves falls under the aligned copy, where nothing plays it, rather than punching a hole in audio that carries on.

A millisecond may still be small enough for Live to round away. If the split does not take, nothing ends up inside the selection and nothing is deactivated — the take carries on playing under the aligned copy, and the log names it.

### How replace keeps the original

Ablign clears the selected range and puts the aligned take there. Live usually keeps the take it displaced on a take lane underneath, by itself — it moves the clip rather than rebuilding it, so warping, clip gain and fades all come along. That is much better than anything an extension could reconstruct.

Usually, not always: it has been seen to leave the take lanes empty, which would put the original in the undo stack and nowhere else. So Ablign reads what it needs to rebuild the take before clearing anything, counts the clips on the take lanes either side of the operation, and only rebuilds when Live did not. Every block the selection displaced lands on the same lane, whatever take each one came from.

The rebuild carries the file, the position and the clip markers, but warp markers, gain and fades have no setter in 1.0.0 and cannot come with it. Which of the two happened only reaches the log — either way the take is on a lane, and undo restores the exact one.

### A note on Max stretch

Lowering it used to be expensive, because a correction refused at one syllable was shared out over the whole take. The limit is now part of the fit, so what one syllable cannot absorb is made up right beside it: on speech by the same speaker, ±25 % measured 2.9 ms of error in the curve against 2.5 at ±100 %, where it used to be 12.1 against 5.8. Lower it if a take warbles on a hard correction. A take that is a long way out still needs the room.

## Verified

Two benches come closest to a real session while having a known right answer. Both score the result at every phoneme boundary, as heard after the stretch, on phrases nothing was tuned on.

`tools/sing-takes.py` makes sung takes: [flite](http://www.festvox.org/flite/) says the words in voices modelled on real speakers, and the WORLD vocoder sings them on a melody, with held notes, and with vibrato, breath and tone that differ between the takes. Mean error, 12 takes of each:

| Sung take | Unaligned | 1.2.0 | 1.3.0 |
|---|---|---|---|
| Double, same singer | 48.8 ms | 16.2 ms | **5.0 ms** |
| Harmony, same singer | 45.2 ms | 16.4 ms | **5.6 ms** |
| Another singer | 57.3 ms | 31.0 ms | **16.0 ms** |
| Another singer, harmony | 64.7 ms | 37.6 ms | **16.2 ms** |
| Words missing | 42.4 ms | 11.0 ms | **4.6 ms** |

`tools/speech-check.ts` does the same with the phrases spoken, 16 takes of each:

| Spoken take | Unaligned | 1.2.0 | 1.3.0 |
|---|---|---|---|
| Same speaker | 33.5 ms | 8.0 ms | **3.3 ms** |
| Another speaker | 87.0 ms | 34.1 ms | **17.1 ms** |
| Words missing | 33.5 ms | 6.6 ms | **3.2 ms** |
| Already tight | 6.4 ms | 4.8 ms | **2.6 ms** |
| Noisy, far out | 60.1 ms | 10.1 ms | **3.3 ms** |

All of it is synthetic. Part of the figure for another singer is the two voices disagreeing about where a phoneme starts. Nothing here has been compared with a commercial aligner: none publishes a figure.

`tools/quality.ts` measures what the stretch *sounds* like rather than where it lands: off-harmonic energy on a sustained vowel, spectral flatness of a stretched sibilant, and whether transients survive. Sustained vowels cost nothing measurable at any ratio tested, and 66 consonant bursts go in and 66 come out with their peaks within 1.5 %.

Sibilants were the one real artefact, and the cause was not obvious. Stretching by a ratio reuses material at a fixed distance of roughly hop x (1 - 1/ratio) — about 293 samples at +40 %, which is a comb near 150 Hz, heard as a metallic whistle. The regularity came from the centre bias: on noise every candidate offset correlates about equally by chance, so the bias decided every grain and put each one exactly on the ideal position. Dropping the bias where nothing periodic is found lets chance spread that distance out. Flatness cost went from −2.5 % to −0.4 % at +12 %, and −4.8 % to −3.3 % at +40 %, with no change to voiced material, transients or alignment accuracy.

Sibilants are also left at their own length rather than stretched. Two takes of the same word hold the s differently, and matching them means stretching one — measured at +50 % on a double whose s is half the length of the guide's. A stretched s is where overlap-add sounds worst, and its duration is the least audible thing about it, so short runs of high-frequency energy are held at their own length and the vowels either side absorb the correction. The words still land in the same place; `tools/sibilant-check.ts` guards it.

That costs a little accuracy on the synthetic bench — mean waveform lag went from 1.9 ms to 3.6 ms when it was added — because its syllables are noisy along their whole length and so are partly protected. Real speech is sibilant for a much smaller share of its duration.

A phrase that starts cold — silence, then a hit — lands its opening attack exactly rather than approximately. In the silence before it every offset matches every other, so the matcher's path there is arbitrary, and the curve used to approach the first attack through an average of that. The silence now carries no weight in the fit, so the curve ramps through it straight to the first audible frame: that is where a correction is free, since nothing plays there. Cold-start attacks measure 0.8 ms, and a uniformly early double is corrected fully instead of partially; `tools/attack-check.ts` guards both.

Two optimisations were tried on the way to those numbers and rejected by measurement: halving the analysis hop, the obvious way to buy resolution, made the mean lag *worse* (3.5 ms to 5.1 at 1.6x the cost — a finer path has more tie-break jitter to smooth), and weighting the old moving average by audibility took it to 16 ms.

`npm run check` runs every suite (`speech-check` skips itself unless `flite` is installed). `tools/align-check.ts` synthesises a guide take of twelve syllables and doubles that drift in known ways, then measures where the syllables actually landed:

| Check | Result |
|---|---|
| Waveform lag, realistic double | 40.8 ms → **0.6 ms** mean, 4.4 ms worst — through sibilant protection |
| Onset error, same take | 42 ms → **2 ms** (27.9x better) |
| Self-alignment is a no-op | peak shift 0.0 ms, residual **−120 dB** |
| Stereo channels stay locked | worst deviation 2.5e-7 |
| Strength is proportional | 100 % lands 0.6 ms out, 50 % 19.7 ms, 0 % 40.8 ms |
| Strength 0 bypasses | 42 ms → 42 ms |
| Max stretch actually binds | harsh double: 20 ms at ±40 %, **4 ms** at ±150 % |
| Level preserved | peak 0.483 vs source 0.483 |

The waveform-lag figure correlates envelopes rather than raw samples: the noisy syllables are *different* noise in the two takes, so their waveforms never correlate however well they are aligned, but their shapes do — and shape is what you line up by eye in the arrangement.

`tools/safety-check.ts` reads the source for the one mistake that kills Live silently — any write reaching through `song.mainTrack` — and checks the mutes are paired with a restore in a `finally`. It is verified by breaking it on purpose: adding `song.mainTrack.mute = true` makes it fail.

`tools/dialog-check.ts` covers what TypeScript cannot see. The dialog is an inlined string reached over `postMessage`, so nothing type-checks across that boundary: it asserts every `getElementById` resolves, that the slider readouts pair up, that every field the dialog emits is one the command actually reads, and that a track named `</script>` cannot break out of the page. `tools/preview-check.ts` puts a click in a take and checks that the dialog draws it at the right time and level. `tools/activate-check.ts` requires the built bundle against a stub host and asserts it registers, and `tools/host-check.ts` goes on to run it: two tracks in, dialog answered, aligned clip placed, original kept, mutes given back.

`npx tsx tools/tighten.ts` sweeps Smoothing against Max stretch on voice-like material. `npx tsx tools/timing.ts` for runtime, around **46 ms per second of stereo audio** on a cloud container where 1.2.0 takes 38, scaling linearly:

```
 10s stereo:   614 ms, 60s: 2859 ms, 180s: 8140 ms
```

Live's own rendering usually costs more than the alignment does, and the guide is only rendered once per run. Everything runs under a cancellable progress dialog.

## Known limits

- **Not calibrated on real voices.** Every number above comes from synthetic takes, unless it says otherwise. The defaults are reasoned and measured, but measured against a signal generator — expect to move Smoothing and Max stretch on real material.
- **Arrangement only.** `renderPreFxAudio` takes beat positions on a track, so a Session slot has no range to render.
- **No group tracks.** A group of audio tracks is an `AudioTrack` to the API, but Live refuses to render one, so groups are left out of the selection. Pick the tracks inside the group.
- **WSOLA, not Élastique.** Held vowels stretched hard can warble. Lowering Max stretch is the lever, at the cost of tightness.
- **The takes must be the same part.** A poor match is logged rather than raised, so a confident wrong answer on genuinely different material is possible. A finished run never interrupts: only a request Ablign cannot carry out, or one that failed, opens a dialog.
- **One part per track.** The features describe one spectral shape per frame; two singers in one track will not align sensibly. A stereo backing pair is fine — align the left and right tracks separately against the lead, which is what ticking both does.

## Requirements

Live 12 Suite on the **beta channel** — 12.4.5 or later, the build that ships the Extensions host. Extensions do not run on the stable Live 12 release. If you are not in the Ableton beta programme yet, you can sign up for it free.

## Install

Get the `.ablx` from [enzoo.fr](https://enzoo.fr/en/extensions.html): enter your email, and the download link arrives right away. Then drop the file onto Live. That is the whole install, with no build step.

## Building it yourself

The Ableton Extensions SDK is deliberately **not** in this repository — its licence forbids redistributing the SDK, or any part of it, outside your own application. Download it free from ableton.com and copy the three packages into `vendor/`:

```
vendor/ableton-extensions-sdk-1.0.0-beta.1.tgz
vendor/ableton-extensions-cli-1.0.0-beta.1.tgz
vendor/ableton-create-extension-1.0.0-beta.1.tgz
```

Then Node 24.16 or later:

```bash
npm install
npm run package
```

For development, enable Developer Mode in Live's *Preferences → Extensions*, copy `.env.example` to `.env` and point `EXTENSION_HOST_PATH` at your own install, then:

```bash
npm start
```

## Licence

MIT — see [LICENSE](LICENSE). The built `.ablx` contains SDK code inlined by the bundler, which the SDK licence expressly permits: it grants the right to distribute applications "using parts or all of the Extensions SDK". What it forbids is shipping the SDK on its own, which is why `vendor/` is git-ignored.

Not affiliated with or endorsed by Ableton AG.
