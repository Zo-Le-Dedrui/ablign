# Changelog

The latest `.ablx` is on the [releases page](https://github.com/Zo-Le-Dedrui/ablign/releases), with the notes for 1.2.0 and earlier.

## 1.5.1: the waveforms show up

- **Fixed: every take said "No preview for this file".** Live does not let extensions read a project's recordings directly, so Ablign now draws the takes from Live's own render.
- The takes are read before the window opens, and the alignment uses the same renders, so nothing is rendered twice.
- Clip gain, warping and fades now show in the picture, and mp3 clips are drawn too.

## 1.5.0: a new window, and drums

- **See what is out of time.** Every take is drawn with the guide's outline in gold on top. Where they part ways, the take is early or late.
- **Zoom in and move along the waveforms** to check a word or a hit.
- **Settings show their effect.** Anything below Silence turns grey, and a band around the pointer shows how far Max shift looks.
- **New Drums mode.** Each hit is moved whole, without being stretched, so attacks stay sharp.

| Drums | Unaligned | Voice mode | Drums mode |
|---|---|---|---|
| Rock beat | 16.9 ms | 4.8 ms | **1.4 ms** |
| Sixteenth hats | 14.2 ms | 7.8 ms | **2.3 ms** |
| Fills | 15.2 ms | 6.0 ms | **1.6 ms** |

## 1.4.0: guitars, basses and keys

- **New Instrument mode.** Only the attacks set the timing, and what rings between them is barely stretched.
- **Max shift and Hold change to suit,** because a riff repeats and Ablign must not land on the next note.

| Instrument | Unaligned | Voice mode | Instrument mode |
|---|---|---|---|
| Strummed chords | 19.5 ms | 5.6 ms | **4.1 ms** |
| Picked notes | 18.7 ms | 4.0 ms | **1.9 ms** |
| Fast sixteenths | 19.3 ms | 25.9 ms | **6.0 ms** |
| Bass | 16.4 ms | 6.0 ms | **3.8 ms** |

## 1.3.0: about three times tighter on vocal doubles

- **Fixing one syllable no longer moves the words around it.**
- **Attacks set the timing, held notes follow smoothly.**
- **It learns the difference between two voices,** which helps harmonies and other singers.
- **Max stretch is cheaper to lower** if a take warbles.

| Voice | Unaligned | 1.2.0 | 1.3.0 |
|---|---|---|---|
| Double, same singer | 48.8 ms | 16.2 ms | **5.0 ms** |
| Harmony, same singer | 45.2 ms | 16.4 ms | **5.6 ms** |
| Another singer | 57.3 ms | 31.0 ms | **16.0 ms** |

## Good to know about these versions

- All figures are mean timing errors on synthesised takes, with parts nothing was tuned on. Keys were not measured. If something sounds wrong on your own takes, please open an issue.
- Another singer is still the hardest case. Check those takes by ear.
- Do not use Drums mode between the microphones of one kit, because that breaks their phase.
- Voice mode is roughly 20 % slower than in 1.2.0.
