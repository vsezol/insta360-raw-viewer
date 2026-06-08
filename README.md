# Insta360 Viewer

A single-page, **no-backend** browser app that opens an Insta360 `.insv` file
locally and shows the **raw dual-fisheye frames** from both lenses plus the
**telemetry** (accelerometer, gyroscope, exposure, frame timestamps, GPS).
Everything runs in the browser — the file is never uploaded anywhere.

It is a low-level inspector: frames are shown **as stored** (no fisheye
undistortion or stitching).

## Features

- Open `.insv` locally via a file picker (uses `File.slice`, so multi-GB files
  are streamed, not loaded whole).
- Both fisheye lenses side by side (**Lens A / Lens B**), stacked on narrow
  screens.
- Supports both dual-fisheye storage layouts, auto-detected:
  - **two video tracks** (one per lens), or
  - **one track** with the two fisheyes packed side-by-side (split in half).
- Full-height app layout: a left **telemetry sidebar** (compact file picker,
  live accel/gyro/exposure values, collapsible camera metadata + raw dump — the
  sidebar scrolls), the two lenses filling the rest (stretched to width but
  never taller than the available height), and a **bottom controls bar**.
- YouTube-style scrubber + frame-accurate navigation (Prev/Next buttons,
  `←`/`→` and `,`/`.` to step one frame, `Space` to play/pause, `Home`/`End`),
  plus a **playback-speed** selector (0.25×–4×).
- Live `frame N / total` counter and current timestamp.
- Telemetry synced to the current frame, degrading gracefully to "unsupported"
  if the trailer can't be read — the frame viewer still works.
- Download the raw snapshot of each lens for the current frame as **PNG**
  (Save A / Save B).

## Run it (must be on localhost)

ES modules and WebCodecs require a **secure context**. Opening `index.html`
directly via `file://` will **not** work. Serve the folder over HTTP:

```sh
cd insta360-viewer
python3 serve.py 8000
```

Then open <http://localhost:8000> in **Chrome or Edge**.

`serve.py` is a tiny static server that disables caching, so reloads always pick
up edits. Plain `python3 -m http.server 8000` also works, but the browser may
cache the ES modules — if a change doesn't show up, hard-reload (Cmd/Ctrl+Shift+R).

## Sample clips for testing

`test-media/` holds two small synthetic H.264 clips (no telemetry) to exercise
the viewer without a real `.insv`:

- `single_track_sbs.mp4` — one track with two fisheye-like halves side by side
  (exercises the single-track split into Lens A / Lens B).
- `two_tracks.mp4` — two separate video tracks (exercises dual-track mode).

For both, the telemetry panel correctly shows "unsupported" (no Insta360
trailer) while frame viewing/navigation works. Verified end-to-end against a
real Insta360 X5 file (dual-track HEVC, 1920×1920 per lens, ~26k frames, gyro +
exposure telemetry).

## Browser support

- **Chrome / Edge**: reliable (WebCodecs `VideoDecoder`).
- **Safari / Firefox**: WebCodecs support is partial; may not work.
- **HEVC / H.265**: decoding usually needs hardware support. If the codec can't
  be decoded, the app detects it (`VideoDecoder.isConfigSupported`) and shows a
  clear message instead of failing silently. H.264 clips are the safe path.

## How it works

| Module | Responsibility |
| --- | --- |
| `insv/demuxer.js` | mp4box.js wrapper: open the File, locate `moov` (skipping a huge `mdat` via the offset `appendBuffer` returns), enumerate video tracks, build a per-sample table (`index ↔ cts ↔ keyframe`) via `getTrackSamplesInfo`, read sample bytes on demand with `File.slice`. |
| `insv/decoder.js` | WebCodecs `VideoDecoder` wrapper: frame-accurate seek by decoding from the nearest preceding keyframe forward to the target; forward stepping reuses decoder state; frames are `close()`d to avoid leaks. |
| `insv/fisheye.js` | Lens layout: which track(s) to decode and how each lens crops a frame (split halves vs. two tracks). |
| `insv/metadata.js` + `insv/protobuf.js` | Insta360 telemetry trailer parser (see below) with a tiny protobuf reader. Soft-fails to "unsupported". |
| `ui/player.js` | Decode + render orchestration, seek coalescing, playback. |
| `ui/scrubber.js`, `ui/metadataPanel.js`, `ui/download.js` | UI pieces. |
| `app.js` | Glue + keyboard + status. |

### Telemetry format

The telemetry parser is ported from the authoritative reference — the
[`telemetry-parser`](https://github.com/AdrianEddy/telemetry-parser) crate by
AdrianEddy (used in **GyroFlow**), module `src/insta360/` — cross-checked
against exiftool's Insta360 support. The trailer lives at the **end** of the
file:

- the last 32 bytes are the ASCII magic `8db42d694ccc418790edff439fe026bf`;
- a 72-byte footer holds the total trailer size;
- records are walked **backwards**, each with a 6-byte header
  `[format u8][id u8][size u32 LE]` and its payload immediately before it;
- known records: `1` ExtraMetadata (protobuf), `3` gyro+accel, `4`/`12`
  exposure, `6` frame timestamps, `7` GPS. The protobuf metadata is decoded
  first because its `is_raw_gyro` flag selects the gyro sample layout
  (20-byte raw `u16` vs. 56-byte `f64`).

## Dependencies (via CDN, no build step)

- [Water.css](https://watercss.kognise.dev/) — classless styling.
- [Material Symbols](https://fonts.google.com/icons) — UI icons (via a `<link>` font).
- [mp4box.js](https://github.com/gpac/mp4box.js) — ISO-BMFF demuxing.
- [WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API) —
  native browser video decoding.

## Roadmap / extension points

The module boundaries are designed so these can be added without rewrites:

- WebGL fisheye **undistortion** and **stitching** (replace `drawLens`).
- Export a **sequence** of frames.
- **Gyro / accel charts** over time from the already-parsed telemetry.

## License

Personal/pet project. The Insta360 trailer layout was derived from the
open-source `telemetry-parser` and exiftool projects — credit to their authors.
