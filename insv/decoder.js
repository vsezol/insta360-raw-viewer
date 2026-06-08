// insv/decoder.js
//
// WebCodecs wrapper providing frame-accurate access to presentation frames.
//
// Design: a VideoDecoder is fed encoded samples in DECODE order and emits
// VideoFrames in PRESENTATION order. We exploit that directly:
//
//   - Sequential forward access (stepping with → or playback) keeps the decoder
//     running and simply consumes the next emitted frame, feeding more input as
//     needed. Each frame is decoded exactly once — no per-frame flush (WebCodecs
//     forbids resuming with a delta frame after flush()) and no whole-GOP cache
//     (holding a long GOP of frames would exhaust the decoder's buffer pool).
//
//   - A jump or backward seek resets the decoder, reconfigures, and feeds from
//     the nearest preceding keyframe, discarding (closing) frames until the
//     target — so memory stays bounded even for long GOPs.
//
// The Player navigates in PRESENTATION-index space and calls decodeFrame(P).
// Ownership: decodeFrame() returns an open VideoFrame the caller must close().

import {
  decodeIndexFor,
  sampleTimestampMicros,
  sampleDurationMicros,
} from './demuxer.js';

const FEED_BATCH = 8; // encoded chunks to feed before waiting for outputs

export class Decoder {
  /**
   * @param {import('./demuxer.js').Track} track
   * @param {import('./demuxer.js').Demuxer} demuxer
   */
  constructor(track, demuxer) {
    this.track = track;
    this.demuxer = demuxer;
    /** @type {VideoDecoder|null} */
    this._decoder = null;
    this._config = null;
    this._error = null;

    /** @type {VideoFrame[]} emitted, not-yet-consumed frames (presentation order) */
    this._out = [];
    this._dequeueWaiters = [];
    this._feedIndex = 0; // next DECODE-order sample to feed
    this._started = false; // configured and feeding within a continuous run
    this._eos = false; // fed everything and flushed
    this._lastP = -1; // last presentation index returned
  }

  static async create(track, demuxer) {
    const decoder = new Decoder(track, demuxer);
    await decoder._init();
    return decoder;
  }

  async _init() {
    if (typeof window === 'undefined' || !('VideoDecoder' in window)) {
      throw new Error(
        'WebCodecs VideoDecoder is not available in this browser. Use a recent Chrome or Edge.',
      );
    }
    const config = {
      codec: this.track.codec,
      codedWidth: this.track.codedWidth,
      codedHeight: this.track.codedHeight,
      description: this.track.description,
    };
    let support;
    try {
      support = await VideoDecoder.isConfigSupported(config);
    } catch {
      support = { supported: false };
    }
    if (!support || !support.supported) {
      const isHevc = /^(hvc1|hev1)/i.test(this.track.codec);
      throw new Error(
        `Codec "${this.track.codec}" cannot be decoded in this browser.` +
          (isHevc
            ? ' HEVC/H.265 usually needs hardware decoding support — try Chrome/Edge on a device with an HEVC-capable GPU.'
            : ' Try a recent Chrome or Edge.'),
      );
    }
    this._config = config;
    this._createDecoder();
  }

  _createDecoder() {
    this._decoder = new VideoDecoder({
      output: (frame) => this._out.push(frame),
      error: (e) => {
        this._error = e;
      },
    });
    this._decoder.addEventListener('dequeue', () => {
      const waiters = this._dequeueWaiters;
      this._dequeueWaiters = [];
      for (const r of waiters) r();
    });
    this._started = false;
    this._eos = false;
    this._feedIndex = 0;
  }

  _syncAtOrBefore(decodeIndex) {
    for (let i = decodeIndex; i >= 0; i--) {
      if (this.track.samples[i].isSync) return i;
    }
    return 0;
  }

  _closeOut() {
    for (const f of this._out) f.close();
    this._out = [];
  }

  _pruneBefore(ts) {
    // Outputs are in presentation (timestamp-ascending) order; drop everything
    // strictly before the target — we've seeked/stepped past those.
    let k = 0;
    while (k < this._out.length && this._out[k].timestamp < ts) {
      this._out[k].close();
      k++;
    }
    if (k) this._out.splice(0, k);
  }

  _waitForDequeue() {
    if (this._decoder.decodeQueueSize === 0) return Promise.resolve();
    return new Promise((resolve) => this._dequeueWaiters.push(resolve));
  }

  _recover() {
    this._error = null;
    try {
      this._decoder.close();
    } catch {}
    this._closeOut();
    this._dequeueWaiters = [];
    this._createDecoder();
  }

  /**
   * Decode and return the VideoFrame for presentation frame P.
   * @param {number} P presentation-order frame index
   * @returns {Promise<VideoFrame>}
   */
  async decodeFrame(P) {
    if (this._error) this._recover();

    const targetDecode = decodeIndexFor(this.track, P);
    const targetTs = sampleTimestampMicros(this.track, targetDecode);
    // Continue the running decoder for forward steps/skips within reach (cheap,
    // decodes through intermediate frames); a backward move or a far jump
    // reconfigures and seeks from the nearest keyframe instead.
    const forwardLimit = Math.max(48, this.track.maxGop);
    const continueForward =
      this._started && !this._eos && P > this._lastP && P - this._lastP <= forwardLimit;

    if (!continueForward) {
      // Seek: reset, reconfigure, feed from the nearest preceding keyframe.
      if (this._decoder.state !== 'unconfigured') {
        try {
          this._decoder.reset();
        } catch {}
      }
      this._closeOut();
      this._decoder.configure(this._config);
      this._feedIndex = this._syncAtOrBefore(targetDecode);
      this._eos = false;
      this._started = true;
    }

    const frame = await this._pumpUntil(targetTs);
    if (this._error) {
      this._started = false;
      throw new Error('Video decode failed.');
    }
    if (!frame) throw new Error(`Could not produce frame ${P}.`);
    this._lastP = P;
    return frame; // caller closes
  }

  async _pumpUntil(targetTs) {
    const total = this.track.samples.length;
    while (true) {
      if (this._error) return null;
      this._pruneBefore(targetTs);

      const i = this._out.findIndex((f) => f.timestamp === targetTs);
      if (i >= 0) {
        const frame = this._out[i];
        this._out.splice(i, 1); // keep later frames for the next forward step
        return frame;
      }
      if (this._eos) return null;

      if (this._feedIndex >= total) {
        await this._decoder.flush(); // drain the reorder tail at end-of-stream
        this._eos = true;
        continue;
      }

      const end = Math.min(this._feedIndex + FEED_BATCH, total);
      for (; this._feedIndex < end; this._feedIndex++) {
        const s = this.track.samples[this._feedIndex];
        const data = await this.demuxer.readSample(this.track, this._feedIndex);
        if (this._error) return null;
        this._decoder.decode(
          new EncodedVideoChunk({
            type: s.isSync ? 'key' : 'delta',
            timestamp: sampleTimestampMicros(this.track, this._feedIndex),
            duration: sampleDurationMicros(this.track, this._feedIndex),
            data,
          }),
        );
      }
      await this._waitForDequeue(); // let outputs for the fed batch arrive
    }
  }

  close() {
    this._closeOut();
    this._dequeueWaiters = [];
    try {
      if (this._decoder && this._decoder.state !== 'closed') this._decoder.close();
    } catch {}
    this._decoder = null;
  }
}
