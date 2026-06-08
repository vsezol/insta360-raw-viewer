// insv/protobuf.js
//
// Tiny protobuf wire-format reader — just enough to decode the Insta360
// "ExtraMetadata" record (a bare protobuf message). No .proto, no codegen.
//
// Wire types: 0 = varint, 1 = 64-bit, 2 = length-delimited, 5 = 32-bit.

/**
 * Decode a protobuf message into a Map<fieldNumber, Array<entry>>, where each
 * entry is one of:
 *   { wire: 0, varint: BigInt }
 *   { wire: 1, bytes: Uint8Array(8) }   // fixed64 / double
 *   { wire: 2, bytes: Uint8Array }      // string / bytes / sub-message
 *   { wire: 5, bytes: Uint8Array(4) }   // fixed32 / float
 * Repeated fields collect multiple entries under the same key.
 *
 * @param {Uint8Array} bytes
 * @returns {Map<number, Array<object>>}
 */
export function decodeMessage(bytes) {
  const fields = new Map();
  let p = 0;
  const end = bytes.length;

  function readVarint() {
    let shift = 0n;
    let result = 0n;
    while (p < end) {
      const b = bytes[p++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
    }
    return result;
  }

  while (p < end) {
    const key = readVarint();
    const field = Number(key >> 3n);
    const wire = Number(key & 7n);
    let entry;

    if (wire === 0) {
      entry = { wire, varint: readVarint() };
    } else if (wire === 1) {
      entry = { wire, bytes: bytes.subarray(p, p + 8) };
      p += 8;
    } else if (wire === 2) {
      const len = Number(readVarint());
      entry = { wire, bytes: bytes.subarray(p, p + len) };
      p += len;
    } else if (wire === 5) {
      entry = { wire, bytes: bytes.subarray(p, p + 4) };
      p += 4;
    } else {
      // Groups (3/4) are deprecated and unused here — stop to stay safe.
      break;
    }

    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push(entry);
  }

  return fields;
}

function first(fields, n, wire) {
  const e = fields.get(n);
  if (!e || !e.length) return undefined;
  const v = e[0];
  return v.wire === wire ? v : undefined;
}

export function pbString(fields, n) {
  const e = first(fields, n, 2);
  return e ? new TextDecoder().decode(e.bytes) : undefined;
}

export function pbVarint(fields, n) {
  const e = first(fields, n, 0);
  return e ? e.varint : undefined;
}

export function pbInt(fields, n) {
  const v = pbVarint(fields, n);
  return v === undefined ? undefined : Number(v);
}

export function pbBool(fields, n) {
  const v = pbVarint(fields, n);
  return v === undefined ? undefined : v !== 0n;
}

export function pbDouble(fields, n) {
  const e = first(fields, n, 1);
  if (!e) return undefined;
  return new DataView(e.bytes.buffer, e.bytes.byteOffset, 8).getFloat64(0, true);
}

export function pbFloat(fields, n) {
  const e = first(fields, n, 5);
  if (!e) return undefined;
  return new DataView(e.bytes.buffer, e.bytes.byteOffset, 4).getFloat32(0, true);
}

export function pbMessage(fields, n) {
  const e = first(fields, n, 2);
  return e ? decodeMessage(e.bytes) : undefined;
}
