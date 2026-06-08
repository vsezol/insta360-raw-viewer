// insv/demuxer.js
//
// Thin wrapper around mp4box.js that:
//   - opens a local File and parses just enough of the ISO-BMFF container to
//     reach `moov` (skipping a huge front-loaded `mdat` via the offset that
//     appendBuffer returns), without loading the whole multi-GB file;
//   - enumerates video tracks;
//   - exposes a per-sample table built from mp4box's `getTrackSamplesInfo`,
//     plus a presentation-order index so navigation follows time, not decode
//     order (these differ when B-frames are present);
//   - reads encoded sample bytes on demand via File.slice.
//
// The decoder module consumes the Track objects produced here.

import { createFile, DataStream } from 'https://cdn.jsdelivr.net/npm/mp4box@0.5.2/+esm';

const CHUNK_SIZE = 1 << 20; // 1 MiB feed chunks while locating moov

/**
 * Extract the raw codec configuration record (avcC/hvcC/vpcC/av1C payload,
 * without the 8-byte box header) needed for VideoDecoder.configure({ description }).
 * @returns {Uint8Array|undefined}
 */
function getCodecDescription(mp4file, trackId) {
  const trak = mp4file.getTrackById(trackId);
  const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];
  for (const entry of entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (box) {
      const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
      box.write(stream);
      // box.write() emits [size(4)][type(4)] + payload; strip the 8-byte header.
      return new Uint8Array(stream.buffer, 8);
    }
  }
  return undefined;
}

/**
 * @typedef {Object} Sample
 * @property {number} index    0-based sample index in DECODE order
 * @property {number} offset   absolute byte offset in the file
 * @property {number} size     encoded size in bytes
 * @property {number} cts      composition (presentation) time, in timescale units
 * @property {number} dts      decode time, in timescale units
 * @property {number} duration sample duration, in timescale units
 * @property {boolean} isSync  true if this is a sync sample (keyframe / RAP)
 */

/**
 * @typedef {Object} Track
 * @property {number} id
 * @property {string} codec
 * @property {number} codedWidth
 * @property {number} codedHeight
 * @property {number} displayWidth
 * @property {number} displayHeight
 * @property {number} timescale
 * @property {number} nbSamples
 * @property {Uint8Array|undefined} description
 * @property {Sample[]} samples            decode order
 * @property {number[]} presentation       presentation pos -> decode index (sorted by cts)
 * @property {number} ctsOffset            cts of the first presented sample
 * @property {number} maxGop               longest run of samples from a sync sample (frames)
 */

export class Demuxer {
  /** @param {File} file */
  constructor(file) {
    this.file = file;
    this._mp4 = null;
    this.info = null;
    /** @type {Track[]} */
    this.videoTracks = [];
  }

  /** @param {File} file @returns {Promise<Demuxer>} */
  static async open(file) {
    const demuxer = new Demuxer(file);
    await demuxer._parse();
    return demuxer;
  }

  _parse() {
    return new Promise((resolve, reject) => {
      const mp4 = createFile();
      this._mp4 = mp4;
      let settled = false;

      mp4.onError = (err) => {
        if (settled) return;
        settled = true;
        reject(new Error('mp4box failed to parse the container: ' + err));
      };

      mp4.onReady = (info) => {
        if (settled) return;
        settled = true;
        this.info = info;
        try {
          this.videoTracks = (info.videoTracks || []).map((t) => this._buildTrack(t));
          resolve();
        } catch (err) {
          reject(err);
        }
      };

      this._feed(mp4).catch((err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
  }

  /**
   * Feed the container to mp4box progressively. appendBuffer returns the next
   * file offset mp4box wants; for a huge front `mdat` that offset jumps past
   * the media data so we reach a trailing `moov` without reading gigabytes.
   */
  async _feed(mp4) {
    const size = this.file.size;
    let pos = 0;
    let guard = 0;
    while (pos < size) {
      if (this.info) return; // onReady already fired
      if (++guard > 100000) throw new Error('Gave up locating moov (too many reads).');
      const end = Math.min(pos + CHUNK_SIZE, size);
      const buffer = await this.file.slice(pos, end).arrayBuffer();
      buffer.fileStart = pos; // mp4box requires this on the ArrayBuffer
      const next = mp4.appendBuffer(buffer);
      if (this.info) return;
      pos = typeof next === 'number' && next > end ? next : end;
    }
    mp4.flush();
  }

  _buildTrack(t) {
    const rawSamples = this._mp4.getTrackSamplesInfo(t.id) || [];
    if (rawSamples.length === 0) {
      throw new Error(
        `Track ${t.id} has no decodable samples (fragmented or unsupported layout).`,
      );
    }
    const samples = rawSamples.map((s) => ({
      index: s.number,
      offset: s.offset,
      size: s.size,
      cts: s.cts,
      dts: s.dts,
      duration: s.duration,
      isSync: !!s.is_sync,
    }));

    // Presentation order: decode indices sorted by composition time.
    const presentation = samples.map((s) => s.index).sort((a, b) => samples[a].cts - samples[b].cts);
    const ctsOffset = samples[presentation[0]].cts;

    // Longest run of samples starting at a sync sample — used to budget the
    // decoder's GOP frame cache.
    let maxGop = 1;
    let run = 0;
    for (const s of samples) {
      run = s.isSync ? 1 : run + 1;
      if (run > maxGop) maxGop = run;
    }

    const codedWidth = (t.video && t.video.width) || t.track_width;
    const codedHeight = (t.video && t.video.height) || t.track_height;

    return {
      id: t.id,
      codec: t.codec,
      codedWidth,
      codedHeight,
      displayWidth: t.track_width || codedWidth,
      displayHeight: t.track_height || codedHeight,
      timescale: t.timescale,
      nbSamples: samples.length,
      description: getCodecDescription(this._mp4, t.id),
      samples,
      presentation,
      ctsOffset,
      maxGop,
    };
  }

  /**
   * Read the encoded bytes of one sample (by DECODE index) on demand.
   * @param {Track} track
   * @param {number} decodeIndex
   * @returns {Promise<Uint8Array>}
   */
  async readSample(track, decodeIndex) {
    const s = track.samples[decodeIndex];
    if (!s) throw new Error(`Sample ${decodeIndex} out of range on track ${track.id}.`);
    const buffer = await this.file.slice(s.offset, s.offset + s.size).arrayBuffer();
    return new Uint8Array(buffer);
  }
}

// --- timing/order helpers ---------------------------------------------------

/** Number of presentation frames on the track. */
export function frameCount(track) {
  return track.presentation.length;
}

/** Map a presentation frame index to its decode-order sample index. */
export function decodeIndexFor(track, presentationIndex) {
  const p = Math.max(0, Math.min(track.presentation.length - 1, presentationIndex));
  return track.presentation[p];
}

/** Presentation time (seconds, zero-based) of a presentation frame. */
export function presentationTimeSeconds(track, presentationIndex) {
  const di = decodeIndexFor(track, presentationIndex);
  return (track.samples[di].cts - track.ctsOffset) / track.timescale;
}

/** WebCodecs timestamp (µs) of a DECODE-order sample. */
export function sampleTimestampMicros(track, decodeIndex) {
  return Math.round((track.samples[decodeIndex].cts * 1e6) / track.timescale);
}

/** Sample duration (µs) of a DECODE-order sample. */
export function sampleDurationMicros(track, decodeIndex) {
  return Math.max(1, Math.round((track.samples[decodeIndex].duration * 1e6) / track.timescale));
}
