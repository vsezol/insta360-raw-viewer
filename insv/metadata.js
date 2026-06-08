// insv/metadata.js
//
// Parser for the proprietary Insta360 telemetry trailer found at the END of an
// .insv file. Ported from the authoritative reference, the `telemetry-parser`
// crate by AdrianEddy (used by GyroFlow), module `src/insta360/`, and
// cross-checked against exiftool's Insta360 support and against the real bytes
// of an Insta360 X5 file.
//
// This module degrades gracefully: any failure returns
// { supported: false, reason } so the frame viewer keeps working even when the
// telemetry cannot be read.
//
// Trailer layout (all little-endian), from the end of the file:
//   - magic: the last 32 bytes are the ASCII string MAGIC.
//   - 72-byte footer: extra_size (u32 @ EOF-40) = total trailer length;
//     version (u32 @ EOF-36); magic (32 bytes @ EOF-32).
//     The trailer starts at fileSize - extra_size (= extraStart).
//   - Each record is stored as [payload (size bytes)][header (6 bytes)], where
//     the header is [format u8][id u8][size u32]. Records are NOT necessarily
//     contiguous.
//   - The LAST record (id 0, "Offsets") is a directory: an array of 10-byte
//     entries [id u8][format u8][size u32][offset u32], where `offset` points
//     to that record's PAYLOAD start, relative to extraStart. This is the
//     authoritative way to locate records and is used when present; a linear
//     backwards walk is the fallback.

import {
  decodeMessage,
  pbString,
  pbInt,
  pbBool,
  pbDouble,
  pbMessage,
} from './protobuf.js';

const MAGIC = '8db42d694ccc418790edff439fe026bf'; // 32 ASCII bytes
const FOOTER_SIZE = 72;
const HEADER_SIZE = 6; // [format u8][id u8][size u32]

const RecordType = {
  Offsets: 0,
  Metadata: 1, // protobuf ExtraMetadata
  Thumbnail: 2,
  Gyro: 3, // accel + gyro
  Exposure: 4,
  ThumbnailExt: 5,
  TimelapseTimestamp: 6, // frame PTS
  Gps: 7,
  AAAData: 9,
  Anchors: 10,
  ExposureSecondary: 12,
  Magnetic: 13,
  TimeMap: 128,
};

// Records we actually decode (others, e.g. large unknown blobs, are skipped so
// we never read megabytes we can't interpret).
const KNOWN_IDS = [
  RecordType.Metadata,
  RecordType.Gyro,
  RecordType.Exposure,
  RecordType.ExposureSecondary,
  RecordType.TimelapseTimestamp,
  RecordType.Gps,
];

/**
 * Parse the Insta360 telemetry trailer from a File.
 * @param {File} file
 * @returns {Promise<object>} result object — never throws.
 */
export async function parseMetadata(file) {
  try {
    return await parse(file);
  } catch (e) {
    return { supported: false, reason: e?.message || String(e) };
  }
}

async function parse(file) {
  if (file.size < FOOTER_SIZE) {
    return { supported: false, reason: 'File is too small to contain a trailer.' };
  }

  // 1. Footer + magic.
  const footer = new Uint8Array(await file.slice(file.size - FOOTER_SIZE).arrayBuffer());
  if (asciiDecode(footer.subarray(FOOTER_SIZE - 32)) !== MAGIC) {
    return {
      supported: false,
      reason: 'No Insta360 telemetry trailer found (magic signature missing).',
    };
  }
  const footerView = new DataView(footer.buffer, footer.byteOffset, footer.byteLength);
  const extraSize = footerView.getUint32(FOOTER_SIZE - 40, true);
  if (extraSize < FOOTER_SIZE || extraSize > file.size) {
    return { supported: false, reason: `Invalid trailer size (${extraSize}).` };
  }
  const extraStart = file.size - extraSize;

  // 2. Locate records — directory (id 0) if present, else linear back-walk.
  const located = await locateRecords(file, extraSize);
  const byId = located.byId; // id -> { offset (rel to extraStart), size, format }

  // 3. Fetch + decode the records we understand.
  const fetchPayload = async (id) => {
    const rec = byId.get(id);
    if (!rec || rec.size <= 0) return null;
    const abs = extraStart + rec.offset;
    const buf = new Uint8Array(await file.slice(abs, abs + rec.size).arrayBuffer());
    return { dv: new DataView(buf.buffer), bytes: buf, size: buf.length };
  };

  // ExtraMetadata first — its is_raw_gyro flag selects the gyro layout.
  let info = {};
  const metaP = await fetchPayload(RecordType.Metadata);
  if (metaP) {
    try {
      info = decodeExtraMetadata(metaP.bytes);
    } catch (e) {
      info = { _error: 'metadata protobuf decode failed: ' + (e?.message || e) };
    }
  }
  const isRaw = !!info.isRawGyro;
  const accRange = info.accRange || 16;
  const gyroRange = info.gyroRange || 2000;

  const gyroP = await fetchPayload(RecordType.Gyro);
  const imu = gyroP ? decodeGyro(gyroP.dv, 0, gyroP.size, isRaw, accRange, gyroRange) : null;

  const expP =
    (await fetchPayload(RecordType.Exposure)) ||
    (await fetchPayload(RecordType.ExposureSecondary));
  const exposure = expP ? decodeExposure(expP.dv, 0, expP.size) : null;

  const tsP = await fetchPayload(RecordType.TimelapseTimestamp);
  const frameTimestamps = tsP ? decodeTimestamps(tsP.dv, 0, tsP.size) : null;

  const gpsP = await fetchPayload(RecordType.Gps);
  const gps = gpsP ? decodeGps(gpsP.dv, 0, gpsP.size) : null;

  // Sizes of all present records (for the raw dump).
  const recordSizes = {};
  for (const [id, rec] of byId) recordSizes[id] = rec.size;

  return {
    supported: true,
    extraSize,
    via: located.via, // 'directory' | 'walk'
    info,
    imu,
    exposure,
    frameTimestamps,
    gps,
    recordSizes,
    units: { gyro: isRaw ? 'deg/s' : 'rad/s', accel: 'g', rawGyro: isRaw },
  };
}

// --- record location --------------------------------------------------------

/**
 * Locate records via the Offsets directory (id 0) when present, else by a
 * linear backwards walk. Returns { byId, via } where each entry is
 * { offset (payload start, relative to extraStart), size, format }.
 */
async function locateRecords(file, extraSize) {
  // The directory (id 0) is the last record before the footer; read a generous
  // tail so we can parse it without loading the whole (possibly huge) trailer.
  const tailLen = Math.min(extraSize, 1 << 16);
  const tail = new Uint8Array(await file.slice(file.size - tailLen).arrayBuffer());
  const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const N = tail.length;

  const dirHeaderPos = N - (FOOTER_SIZE + HEADER_SIZE);
  if (dirHeaderPos >= 0) {
    const id = dv.getUint8(dirHeaderPos + 1);
    const dirSize = dv.getUint32(dirHeaderPos + 2, true);
    const payStart = dirHeaderPos - dirSize;
    if (id === RecordType.Offsets && dirSize > 0 && payStart >= 0) {
      const byId = new Map();
      for (let p = payStart; p + 10 <= dirHeaderPos; p += 10) {
        const eid = dv.getUint8(p);
        const eformat = dv.getUint8(p + 1);
        const esize = dv.getUint32(p + 2, true);
        const eoffset = dv.getUint32(p + 6, true);
        if (eid > 0 && esize > 0) byId.set(eid, { offset: eoffset, size: esize, format: eformat });
      }
      if (byId.size > 0) return { byId, via: 'directory' };
    }
  }

  return { byId: await linearWalk(file, extraSize), via: 'walk' };
}

/**
 * Linear backwards walk (fallback for files without a directory). Assumes
 * contiguous records and is less reliable than the directory — kept for older
 * cameras. Returns offsets relative to extraStart (payload start).
 */
async function linearWalk(file, extraSize) {
  const trailer = new Uint8Array(await file.slice(file.size - extraSize).arrayBuffer());
  const dv = new DataView(trailer.buffer, trailer.byteOffset, trailer.byteLength);
  const N = trailer.length;
  const byId = new Map();
  let offset = FOOTER_SIZE + HEADER_SIZE;
  let guard = 0;
  while (offset < extraSize) {
    if (++guard > 5000000) break;
    const headerPos = N - offset;
    if (headerPos < 0) break;
    const id = dv.getUint8(headerPos + 1);
    const size = dv.getUint32(headerPos + 2, true);
    const payloadStart = headerPos - size;
    if (payloadStart < 0) break;
    if (!byId.has(id) && KNOWN_IDS.includes(id)) {
      byId.set(id, { offset: payloadStart, size, format: dv.getUint8(headerPos) });
    }
    offset += size + HEADER_SIZE;
  }
  return byId;
}

// --- ExtraMetadata (record id 1, protobuf) ----------------------------------

function decodeExtraMetadata(bytes) {
  const f = decodeMessage(bytes);
  const dim = pbMessage(f, 19); // Vector2 { x=1, y=2 }
  const cfg = pbMessage(f, 65); // GyroConfigInfo { acc_range=1, gyro_range=2 }
  return {
    serialNumber: pbString(f, 1),
    cameraType: pbString(f, 2), // model, e.g. "Insta360 X5"
    fwVersion: pbString(f, 3),
    fileType: pbString(f, 4),
    creationTime: pbInt(f, 7),
    width: dim ? pbInt(dim, 1) : undefined,
    height: dim ? pbInt(dim, 2) : undefined,
    frameRate: pbInt(f, 20),
    firstFrameTimestamp: pbInt(f, 24),
    rollingShutterTime: pbDouble(f, 25),
    gyroTimestamp: pbDouble(f, 28),
    hasGyroTimestamp: pbBool(f, 29),
    totalFrames: pbInt(f, 40),
    isRawGyro: pbBool(f, 62),
    accRange: cfg ? pbInt(cfg, 1) : undefined,
    gyroRange: cfg ? pbInt(cfg, 2) : undefined,
  };
}

// --- Gyro + accelerometer (record id 3) -------------------------------------

function decodeGyro(dv, start, size, isRaw, accRange, gyroRange) {
  const itemSize = isRaw ? 8 + 6 * 2 : 8 + 6 * 8; // 20 or 56 bytes
  const count = Math.floor(size / itemSize);
  const accScale = 32768 / (accRange || 16);
  const gyroScale = 32768 / (gyroRange || 2000);
  const samples = new Array(count);

  let p = start;
  for (let i = 0; i < count; i++) {
    const t = Number(dv.getBigUint64(p, true)) / 1000; // ms
    let ax, ay, az, gx, gy, gz;
    if (isRaw) {
      ax = (dv.getUint16(p + 8, true) - 32768) / accScale;
      ay = (dv.getUint16(p + 10, true) - 32768) / accScale;
      az = (dv.getUint16(p + 12, true) - 32768) / accScale;
      gx = (dv.getUint16(p + 14, true) - 32768) / gyroScale;
      gy = (dv.getUint16(p + 16, true) - 32768) / gyroScale;
      gz = (dv.getUint16(p + 18, true) - 32768) / gyroScale;
    } else {
      ax = dv.getFloat64(p + 8, true);
      ay = dv.getFloat64(p + 16, true);
      az = dv.getFloat64(p + 24, true);
      gx = dv.getFloat64(p + 32, true);
      gy = dv.getFloat64(p + 40, true);
      gz = dv.getFloat64(p + 48, true);
    }
    samples[i] = { t, ax, ay, az, gx, gy, gz };
    p += itemSize;
  }

  const t0 = count ? samples[0].t : 0;
  for (const s of samples) s.rel = (s.t - t0) / 1000; // seconds from first sample
  return { count, samples };
}

// --- Exposure (record id 4 / 12) --------------------------------------------

function decodeExposure(dv, start, size) {
  const itemSize = 16; // u64 ts + f64 shutter
  const count = Math.floor(size / itemSize);
  const samples = new Array(count);
  let p = start;
  for (let i = 0; i < count; i++) {
    const t = Number(dv.getBigUint64(p, true)) / 1000; // ms
    const shutter = dv.getFloat64(p + 8, true); // seconds
    samples[i] = { t, shutter };
    p += itemSize;
  }
  const t0 = count ? samples[0].t : 0;
  for (const s of samples) s.rel = (s.t - t0) / 1000;
  return { count, samples };
}

// --- Frame timestamps (record id 6) -----------------------------------------

function decodeTimestamps(dv, start, size) {
  const itemSize = 8;
  const count = Math.floor(size / itemSize);
  const samples = new Array(count);
  let p = start;
  for (let i = 0; i < count; i++) {
    samples[i] = Number(dv.getBigUint64(p, true)) / 1000; // ms
    p += itemSize;
  }
  return { count, samples };
}

// --- GPS (record id 7) ------------------------------------------------------

function decodeGps(dv, start, size) {
  const itemSize = 53;
  const count = Math.floor(size / itemSize);
  const samples = new Array(count);
  let p = start;
  for (let i = 0; i < count; i++) {
    const seconds = Number(dv.getBigUint64(p, true));
    const millis = dv.getUint16(p + 8, true);
    const fix = String.fromCharCode(dv.getUint8(p + 10));
    let lat = dv.getFloat64(p + 11, true);
    const latDir = String.fromCharCode(dv.getUint8(p + 19));
    let lon = dv.getFloat64(p + 20, true);
    const lonDir = String.fromCharCode(dv.getUint8(p + 28));
    const speed = dv.getFloat64(p + 29, true); // m/s
    const track = dv.getFloat64(p + 37, true); // heading deg
    const altitude = dv.getFloat64(p + 45, true);
    if (latDir === 'S') lat = -Math.abs(lat);
    if (lonDir === 'W' || lonDir === 'O') lon = -Math.abs(lon);
    samples[i] = {
      timestamp: seconds + millis / 1000,
      fix,
      lat,
      lon,
      speedKmh: speed * 3.6,
      track,
      altitude,
    };
    p += itemSize;
  }
  return { count, samples };
}

// --- helpers ----------------------------------------------------------------

function asciiDecode(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return s;
}

/**
 * Binary-search the sample whose `.rel` (seconds) is nearest `timeSec`.
 * @param {{rel:number}[]} samples sorted ascending by rel
 */
export function nearestByRel(samples, timeSec) {
  if (!samples || samples.length === 0) return null;
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].rel < timeSec) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(samples[lo - 1].rel - timeSec) <= Math.abs(samples[lo].rel - timeSec)) {
    return samples[lo - 1];
  }
  return samples[lo];
}
