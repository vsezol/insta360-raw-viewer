// ui/player.js
//
// Orchestrates decoding + rendering for the two lens canvases and exposes a
// simple transport (goto/next/prev/play/pause). Navigation is in PRESENTATION
// frame space (time order); each decoder is fed the decode-order index its own
// track maps that presentation frame to.
//
// Seek coalescing: while a decode is in flight, repeated goto() calls just
// update the target; the in-flight result is discarded if a newer target
// arrived. This keeps scrubbing responsive and avoids overlapping decodes on a
// single stateful decoder.

import { drawLens } from '../insv/fisheye.js';
import { frameCount, presentationTimeSeconds } from '../insv/demuxer.js';

export class Player {
  /**
   * @param {object} opts
   * @param {import('../insv/demuxer.js').Demuxer} opts.demuxer
   * @param {import('../insv/fisheye.js').LensPlan} opts.plan
   * @param {import('../insv/decoder.js').Decoder[]} opts.decoders  one per plan.tracks
   * @param {HTMLCanvasElement[]} opts.canvases  [lensA, lensB]
   * @param {(meta:{index:number,total:number,timeSec:number})=>void} [opts.onFrame]
   * @param {(err:Error)=>void} [opts.onError]
   */
  constructor({ demuxer, plan, decoders, canvases, onFrame, onError }) {
    this.demuxer = demuxer;
    this.plan = plan;
    this.decoders = decoders;
    this.canvases = canvases;
    this.ctxs = canvases.map((c) => c.getContext('2d'));
    this.onFrame = onFrame;
    this.onError = onError;

    this._track0 = decoders[0].track;
    this.total = frameCount(this._track0);
    this.fps = estimateFps(this._track0);
    this.playbackRate = 1;

    this._current = -1;
    this._target = 0;
    this._running = false;
    this._playing = false;
    this._playTimer = null;
  }

  get current() {
    return this._current;
  }

  /** Seek to a presentation frame index (coalesced). */
  async goto(index) {
    index = clamp(index, 0, this.total - 1);
    this._target = index;
    if (this._running) return; // the active loop will pick up the new target
    this._running = true;
    try {
      while (this._target !== this._current) {
        const want = this._target;
        let frames;
        try {
          frames = await Promise.all(this.decoders.map((d) => d.decodeFrame(want)));
        } catch (err) {
          this.pause();
          if (this.onError) this.onError(err);
          return;
        }
        if (this._target !== want) {
          frames.forEach((f) => f && f.close()); // superseded — drop
          continue;
        }
        this._renderFrames(frames);
        frames.forEach((f) => f && f.close());
        this._current = want;
        if (this.onFrame) this.onFrame(this.frameMeta(want));
      }
    } finally {
      this._running = false;
    }
  }

  _renderFrames(frames) {
    this.plan.lenses.forEach((lens, i) => {
      const frame = frames[lens.trackSlot];
      if (frame) drawLens(this.ctxs[i], frame, lens.crop);
    });
  }

  frameMeta(index) {
    return {
      index,
      total: this.total,
      timeSec: presentationTimeSeconds(this._track0, index),
    };
  }

  /**
   * External seek (scrubber / keyboard). Renders the target frame and, if
   * playing, rebases the playback clock so playback continues from there
   * instead of snapping back to where it was.
   */
  seek(index) {
    index = clamp(index, 0, this.total - 1);
    if (this._playing) {
      this._anchorFrame = index;
      this._anchorTime = performance.now();
    }
    return this.goto(index);
  }

  next() {
    this.seek((this._current < 0 ? 0 : this._current) + 1);
  }

  prev() {
    this.seek((this._current < 0 ? 0 : this._current) - 1);
  }

  // --- playback -------------------------------------------------------------

  play() {
    if (this._playing) return;
    if (this._current >= this.total - 1) this._current = -1; // restart from start
    this._playing = true;
    this._rebasePlayback();
    this._tick();
  }

  pause() {
    this._playing = false;
    clearTimeout(this._playTimer);
    this._playTimer = null;
  }

  toggle() {
    if (this._playing) this.pause();
    else this.play();
  }

  get playing() {
    return this._playing;
  }

  /** Set playback speed (1 = real time). Rebases the clock if playing. */
  setPlaybackRate(rate) {
    this.playbackRate = rate > 0 ? rate : 1;
    if (this._playing) this._rebasePlayback();
  }

  _rebasePlayback() {
    this._anchorFrame = this._current < 0 ? 0 : this._current;
    this._anchorTime = performance.now();
  }

  // Time-based playback: the target frame is derived from real elapsed time ×
  // fps × rate. Low rates show each frame for several ticks (slow motion); high
  // rates advance faster, skipping frames when decode can't keep up.
  _tick() {
    if (!this._playing) return;
    const elapsedSec = (performance.now() - this._anchorTime) / 1000;
    const target = this._anchorFrame + Math.round(elapsedSec * this.fps * (this.playbackRate || 1));

    if (target >= this.total - 1) {
      this.goto(this.total - 1);
      this.pause();
      return;
    }
    if (target <= this._current) {
      // Next frame isn't due yet (slow motion) — wait without decoding.
      this._playTimer = setTimeout(() => this._tick(), 16);
      return;
    }
    this.goto(target).then(() => {
      if (this._playing) this._playTimer = setTimeout(() => this._tick(), 16);
    });
  }

  close() {
    this.pause();
    this.decoders.forEach((d) => d.close());
  }
}

function clamp(v, lo, hi) {
  v = Math.round(v) || 0;
  return Math.max(lo, Math.min(hi, v));
}

function estimateFps(track) {
  const s = track.samples;
  if (s.length > 1 && s[0].duration > 0) {
    return Math.max(1, Math.round(track.timescale / s[0].duration));
  }
  return 30;
}
