// insv/fisheye.js
//
// Maps decoded video frame(s) onto the two fisheye lens views. Two storage
// layouts are supported and auto-detected by the number of video tracks:
//
//   1. Two video tracks  -> one lens per track (Lens A = track 0, Lens B = track 1).
//   2. One video track   -> the two fisheyes are packed side-by-side in a single
//      frame; Lens A = left half, Lens B = right half.
//
// This module deliberately knows nothing about decoding. It produces a "plan"
// (which tracks to decode + how each lens crops a frame) and a drawLens helper.
// Future undistortion/stitching can replace drawLens without touching the rest.

/**
 * @typedef {Object} LensCrop  fractional crop rectangle within a source frame
 * @property {number} x      left, 0..1
 * @property {number} y      top, 0..1
 * @property {number} wFrac  width fraction, 0..1
 * @property {number} hFrac  height fraction, 0..1
 */

/**
 * @typedef {Object} Lens
 * @property {string} label
 * @property {number} trackSlot  index into the plan's `tracks` array (and the
 *                                array of decoded frames) this lens reads from
 * @property {LensCrop|null} crop  null = use the whole frame
 */

/**
 * @typedef {Object} LensPlan
 * @property {'single-track-split'|'dual-track'} mode
 * @property {import('./demuxer.js').Track[]} tracks  unique tracks to decode
 * @property {Lens[]} lenses  always length 2 (Lens A, Lens B)
 */

/**
 * @param {import('./demuxer.js').Track[]} videoTracks
 * @returns {LensPlan}
 */
export function planLenses(videoTracks) {
  if (videoTracks.length >= 2) {
    return {
      mode: 'dual-track',
      tracks: [videoTracks[0], videoTracks[1]],
      lenses: [
        { label: 'Lens A', trackSlot: 0, crop: null },
        { label: 'Lens B', trackSlot: 1, crop: null },
      ],
    };
  }

  // Single track: split left/right halves.
  const track = videoTracks[0];
  return {
    mode: 'single-track-split',
    tracks: [track],
    lenses: [
      { label: 'Lens A', trackSlot: 0, crop: { x: 0, y: 0, wFrac: 0.5, hFrac: 1 } },
      { label: 'Lens B', trackSlot: 0, crop: { x: 0.5, y: 0, wFrac: 0.5, hFrac: 1 } },
    ],
  };
}

/**
 * Draw a (cropped) VideoFrame into a canvas, sizing the canvas pixel buffer to
 * the raw source pixels so exports are full resolution.
 * @param {CanvasRenderingContext2D} ctx
 * @param {VideoFrame} frame
 * @param {LensCrop|null} crop
 */
export function drawLens(ctx, frame, crop) {
  const fw = frame.displayWidth || frame.codedWidth;
  const fh = frame.displayHeight || frame.codedHeight;

  const sx = crop ? Math.round(crop.x * fw) : 0;
  const sy = crop ? Math.round(crop.y * fh) : 0;
  const sw = crop ? Math.round(crop.wFrac * fw) : fw;
  const sh = crop ? Math.round(crop.hFrac * fh) : fh;

  const canvas = ctx.canvas;
  if (canvas.width !== sw || canvas.height !== sh) {
    canvas.width = sw;
    canvas.height = sh;
  }
  ctx.drawImage(frame, sx, sy, sw, sh, 0, 0, sw, sh);
}
