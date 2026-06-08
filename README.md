# Insta360 Viewer

Read the **raw dual-fisheye frames** and **telemetry** — gyroscope, accelerometer,
exposure, timestamps, camera info — straight out of an Insta360 `.insv` file,
right in your browser. No backend, no upload: the file never leaves your machine.

![Insta360 Viewer](examples/screenshot.png)

## What it does

- 📷 Shows **both fisheye lenses** raw and undistorted (Lens A / Lens B)
- 📊 Decodes the **Insta360 telemetry trailer** — gyro, accel, exposure, camera
  metadata — synced to the current frame
- 🎞️ Frame-accurate **scrubbing, stepping, and variable-speed playback**
- 💾 **Save** either lens of the current frame as PNG
- 🔒 **100% local** — everything runs in the browser

## Run it

WebCodecs needs a secure context (`localhost` or HTTPS), so serve the folder:

```sh
npx serve
```

Open the printed URL in **Chrome or Edge** — or use the hosted version:
**<https://insta360-raw-viewer.vercel.app>**

## Good to know

- Best in **Chrome / Edge** (WebCodecs). HEVC/H.265 needs hardware decode
  support; the app detects this and tells you if a codec can't be decoded.
- Auto-handles both dual-fisheye layouts: one side-by-side track, or two tracks.
- Multi-GB files are streamed via `File.slice` — never loaded whole.

## Built with

[mp4box.js](https://github.com/gpac/mp4box.js) ·
[WebCodecs](https://developer.mozilla.org/en-US/docs/Web/API/WebCodecs_API) ·
[Water.css](https://watercss.kognise.dev/) ·
[Material Symbols](https://fonts.google.com/icons)

The Insta360 telemetry format is ported from
[telemetry-parser](https://github.com/AdrianEddy/telemetry-parser) (GyroFlow) and
cross-checked against exiftool.
